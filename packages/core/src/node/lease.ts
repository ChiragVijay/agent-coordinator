import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { KeyedQueue } from "./fsutil";

/** Who is running a thread's turn: one VS Code window, by its extension host process. */
export interface LeaseOwner {
  pid: number;
  /** The machine the process runs on, as `machineKey` names it; pids only mean something there. */
  host: string;
  window: string;
  at: string;
}

/**
 * Names the machine a process runs on, for telling whether a lease's pid can be checked here.
 * WSL shares the Windows host name but not its processes, and two WSL distributions share it
 * too, so each counts as its own machine: their leases go by the heartbeat, like a shared folder's.
 */
export function machineKey(
  host = os.hostname(),
  platform: NodeJS.Platform = process.platform,
  release = os.release(),
  distro = process.env.WSL_DISTRO_NAME,
): string {
  const wsl = platform === "linux" && (distro !== undefined || /microsoft/i.test(release));
  return wsl ? `${host}/wsl/${distro ?? ""}` : `${host}/${platform}`;
}

/** How often a window says it is still running its turns. */
const HEARTBEAT_MS = 30_000;
/** A lease from another machine (a shared folder) counts as gone after this long without a word. */
const STALE_MS = 3 * 60_000;
/** On this machine a lease lasts while its process lives; this only guards against a reused pid. */
const STALE_SAME_HOST_MS = 24 * 60 * 60_000;
/** A takeover lock older than this was left by a window that died holding it. */
const LOCK_STALE_MS = 10_000;

/**
 * Turn leases: while a VS Code window runs an agent turn on a thread, it holds a small file in
 * the project's `live/` folder. Every window on the same project reads these, so a turn running
 * in one window shows as running in all of them and no other window settles it, starts a second
 * turn on it, or removes its worktree. A lease whose window is gone (its process ended) does not
 * count, so a crash never leaves a thread locked.
 */
export class TurnLeases {
  /** Outside the thread id alphabet so no task can share this project-wide lease. */
  static readonly folder = "_folder";
  private readonly machine = machineKey();
  /** This window's id, unique per extension host. */
  readonly window: string;
  private readonly held = new Set<string>();
  /**
   * What this window does to one lease goes one at a time, in the order asked. So two takes at once
   * both get it, and one that comes while the lease is let go of ends up with a lease of its own.
   */
  private readonly order = new KeyedQueue();
  private timer: NodeJS.Timeout | undefined;
  private readonly now: () => Date;

  constructor(
    private readonly dir: string,
    opts: { window?: string; now?: () => Date } = {},
  ) {
    this.window = opts.window ?? randomUUID();
    this.now = opts.now ?? (() => new Date());
  }

  /**
   * Takes the thread's lease. Returns null when it is now ours, or the window that has it. It is the
   * window's, however often it takes it: one release lets go of it.
   */
  acquire(threadId: string): Promise<LeaseOwner | null> {
    return this.order.run(threadId, () => this.take(threadId));
  }

  private async take(threadId: string): Promise<LeaseOwner | null> {
    if (this.held.has(threadId)) return null;
    await this.ensureDir();
    for (let attempt = 0; attempt < 2; attempt++) {
      if (await this.create(threadId)) {
        this.held.add(threadId);
        this.startHeartbeat();
        return null;
      }
      const owner = await this.read(threadId);
      if (owner && owner.window === this.window) {
        this.held.add(threadId);
        this.startHeartbeat();
        return null;
      }
      if (owner && this.alive(owner)) return owner;
      // The window that held it is gone: take it over. Under the lock, and only if the lease is
      // still that window's, so two windows taking it over at once cannot remove each other's. A
      // file that is not there is left alone: another window may be about to put its own there.
      const cleared = await this.locked(threadId, async () => {
        const there = await fs.stat(this.file(threadId)).then(() => true, (err: NodeJS.ErrnoException) => err.code !== "ENOENT");
        if (!there) return true;
        const now = await this.read(threadId);
        if (now?.window !== owner?.window || now?.at !== owner?.at) return false;
        await fs.rm(this.file(threadId), { force: true });
        return true;
      });
      if (cleared !== true) break;
    }
    return (await this.read(threadId)) ?? { pid: 0, host: "", window: "", at: "" };
  }

  release(threadId: string): Promise<void> {
    return this.order.run(threadId, () => this.letGo(threadId));
  }

  private async letGo(threadId: string): Promise<void> {
    if (!this.held.delete(threadId)) return;
    const owner = await this.read(threadId);
    if (!owner || owner.window === this.window) await fs.rm(this.file(threadId), { force: true }).catch(() => undefined);
    if (this.held.size === 0) this.stopHeartbeat();
  }

  holds(threadId: string): boolean {
    return this.held.has(threadId);
  }

  /** The live window, other than this one, running a turn on the thread, if any. */
  async elsewhere(threadId: string): Promise<LeaseOwner | null> {
    if (this.held.has(threadId)) return null;
    const owner = await this.read(threadId);
    if (!owner || owner.window === this.window) return null;
    return this.alive(owner) ? owner : null;
  }

  /** Releases every lease (the window is closing or reloading the project). */
  async dispose(): Promise<void> {
    this.stopHeartbeat();
    await Promise.all([...this.held].map((id) => this.release(id)));
  }

  private alive(owner: LeaseOwner): boolean {
    const age = this.now().getTime() - Date.parse(owner.at);
    if (owner.host === this.machine) return processAlive(owner.pid) && !(age > STALE_SAME_HOST_MS);
    // A clock ahead of ours makes the age negative; the lease still lapses STALE_MS after its time.
    return Math.abs(age) < STALE_MS;
  }

  private me(): LeaseOwner {
    return { pid: process.pid, host: this.machine, window: this.window, at: this.now().toISOString() };
  }

  private async read(threadId: string): Promise<LeaseOwner | null> {
    try {
      const raw = JSON.parse(await fs.readFile(this.file(threadId), "utf8")) as Partial<LeaseOwner>;
      if (typeof raw.pid !== "number" || typeof raw.window !== "string" || typeof raw.at !== "string") return null;
      return { pid: raw.pid, host: typeof raw.host === "string" ? raw.host : "", window: raw.window, at: raw.at };
    } catch {
      return null;
    }
  }

  /**
   * Runs `fn` while holding the thread's lock file, which only takeovers and heartbeats use.
   * Returns false without running it when another window holds the lock. A lock left by a
   * window that died mid-takeover is cleared after a short while.
   */
  private async locked<T>(threadId: string, fn: () => Promise<T>): Promise<T | undefined> {
    const lock = `${this.file(threadId)}.lock`;
    try {
      await fs.writeFile(lock, this.window, { flag: "wx" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const stat = await fs.stat(lock).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > LOCK_STALE_MS) await fs.rm(lock, { force: true });
      return undefined;
    }
    try {
      return await fn();
    } finally {
      await fs.rm(lock, { force: true });
    }
  }

  /**
   * Creates the lease file only if there is none, whole: it is written aside and linked into
   * place, so no other window ever reads it half-written. Where the file system has no links,
   * it is created exclusively and written.
   */
  private async create(threadId: string): Promise<boolean> {
    const file = this.file(threadId);
    const temp = `${file}.${randomUUID()}.tmp`;
    await fs.writeFile(temp, JSON.stringify(this.me()));
    try {
      await fs.link(temp, file);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return false;
      if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EXDEV" && code !== "ENOSYS") throw err;
    } finally {
      await fs.rm(temp, { force: true });
    }
    try {
      await fs.writeFile(file, JSON.stringify(this.me()), { flag: "wx" });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw err;
    }
  }

  private file(threadId: string): string {
    if (threadId !== TurnLeases.folder && !/^[a-z0-9][a-z0-9-]*$/.test(threadId)) throw new Error(`Not a thread id: ${threadId}`);
    return path.join(this.dir, `${threadId}.json`);
  }

  private async ensureDir(): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
    // Leases are machine state: keep them out of git even when the project lives in the repo.
    const ignore = path.join(this.dir, ".gitignore");
    await fs.writeFile(ignore, "*\n", { flag: "wx" }).catch(() => undefined);
  }

  private startHeartbeat(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.beat(), HEARTBEAT_MS);
    this.timer.unref?.();
  }

  private stopHeartbeat(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Exposed for tests: one heartbeat now. */
  async beat(): Promise<void> {
    for (const id of Array.from(this.held)) {
      await this.order.run(id, () => this.locked(id, async () => {
        const owner = await this.read(id);
        // Another window took it over (this one looked dead to it): it is theirs now.
        if (owner && owner.window !== this.window) {
          this.held.delete(id);
          return;
        }
        if (this.held.has(id)) await fs.writeFile(this.file(id), JSON.stringify(this.me()));
      })).catch(() => undefined);
    }
  }
}

/** Whether a process is running. `kill(pid, 0)` only checks; EPERM means it exists but is someone else's. */
export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
