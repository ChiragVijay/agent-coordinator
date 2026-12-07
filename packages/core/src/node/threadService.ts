import * as path from "node:path";
import { slugify } from "../ids";
import { applyEvent, replay } from "../reduce";
import type { AgentId, Thread, ThreadEvent } from "../schema";
import { exists, KeyedQueue } from "./fsutil";
import { Git, GitError } from "./git";
import type { Store } from "./store";

/** Event without the fields the service fills in. */
type NewEvent = ThreadEvent extends infer E ? (E extends ThreadEvent ? Omit<E, "v" | "ts" | "threadId"> : never) : never;

export class ThreadError extends Error {}

/**
 * Creates and manages threads. Every change is first appended to the thread's event log and
 * then folded into its snapshot, so the log is always the source of truth.
 *
 * Safety: worktrees are only removed with `git worktree remove` (which refuses when there are
 * changes); the forced path is reserved for an explicit Discard. Nothing here merges.
 */
export class ThreadService {
  private readonly lock = new KeyedQueue();
  private threads = new Map<string, Thread>();

  constructor(
    private readonly store: Store,
    private readonly repoRoot: string,
    private readonly git: Git = new Git(),
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * Rebuilds every thread by replaying its log. The snapshot file is only used when there is no
   * log (for example a repo-mode checkout, where logs are git-ignored), and is repaired when it
   * disagrees with the replay.
   */
  async load(): Promise<Thread[]> {
    const next = new Map<string, Thread>();
    for (const id of await this.store.listThreadIds()) {
      const { records } = await this.store.readEvents(id);
      const replayed = replay(records);
      const snapshot = await this.store.readThread(id);
      const thread = replayed ?? snapshot;
      if (!thread) continue;
      if (replayed && JSON.stringify(replayed) !== JSON.stringify(snapshot)) await this.store.saveThread(replayed);
      next.set(id, thread);
    }
    this.threads = next;
    return this.list();
  }

  list(): Thread[] {
    return [...this.threads.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(id: string): Thread {
    const t = this.threads.get(id);
    if (!t) throw new ThreadError("That thread no longer exists.");
    return t;
  }

  async create(input: { name: string; agent: AgentId }): Promise<Thread> {
    const name = input.name.trim();
    if (!name) throw new ThreadError("Give the thread a name.");
    return this.lock.run("create", async () => {
      if (!(await this.git.hasCommits(this.repoRoot))) {
        throw new ThreadError("This repository has no commits yet. Make a first commit, then create a thread.");
      }
      const baseBranch = await this.git.currentBranch(this.repoRoot);
      const id = await this.uniqueId(slugify(name));
      const branch = `ac/${id}`;
      const worktreePath = path.join(this.store.worktreeRoot, id);
      try {
        await this.git.addWorktree(this.repoRoot, worktreePath, branch, baseBranch);
      } catch (err) {
        throw new ThreadError(`Could not create the worktree: ${err instanceof GitError ? err.stderr.trim() : String(err)}`);
      }
      const at = this.now().toISOString();
      const thread: Thread = {
        id,
        name,
        agent: input.agent,
        status: "idle",
        worktreePath,
        branch,
        baseBranch,
        agentSessionId: null,
        keptReason: null,
        discarded: false,
        createdAt: at,
        updatedAt: at,
      };
      return this.commit(id, [{ type: "thread-created", payload: thread }]);
    });
  }

  rename(id: string, name: string): Promise<Thread> {
    const clean = name.trim();
    if (!clean) return Promise.reject(new ThreadError("Give the thread a name."));
    return this.serial(id, async () => {
      if (this.get(id).name === clean) return this.get(id);
      return this.commit(id, [{ type: "thread-renamed", payload: { name: clean } }]);
    });
  }

  pause(id: string): Promise<Thread> {
    return this.serial(id, async () => {
      const t = this.get(id);
      if (t.status === "paused") return t;
      if (t.status !== "idle") throw new ThreadError(`Only an idle thread can be paused (this one is ${t.status}).`);
      return this.commit(id, [{ type: "status-changed", payload: { status: "paused" } }]);
    });
  }

  resume(id: string): Promise<Thread> {
    return this.serial(id, async () => {
      const t = this.get(id);
      if (t.status !== "paused") return t;
      return this.commit(id, [{ type: "status-changed", payload: { status: "idle" } }]);
    });
  }

  /**
   * Archives a thread: keeps its log and branch, and removes its worktree only when that is
   * safe. A worktree with uncommitted changes is kept, and the thread says why.
   */
  archive(id: string): Promise<Thread> {
    return this.serial(id, async () => {
      const t = this.get(id);
      if (t.status === "archived") return t;
      if (t.status === "running" || t.status === "awaiting-approval") {
        throw new ThreadError("Stop the thread's turn before archiving it.");
      }
      const events: NewEvent[] = [{ type: "status-changed", payload: { status: "archived" } }];
      if (t.worktreePath && (await exists(t.worktreePath))) {
        let keep: string | null = null;
        try {
          if (await this.git.isDirty(t.worktreePath)) keep = "The worktree has uncommitted changes, so it was kept.";
          else await this.git.removeWorktree(this.repoRoot, t.worktreePath);
        } catch (err) {
          keep = `git would not remove the worktree, so it was kept: ${err instanceof GitError ? err.stderr.trim() : String(err)}`;
        }
        events.push(
          keep
            ? { type: "worktree-kept", payload: { reason: keep } }
            : { type: "worktree-removed", payload: { branchDeleted: false, discarded: false } },
        );
      } else if (t.worktreePath) {
        await this.git.pruneWorktrees(this.repoRoot).catch(() => undefined);
        events.push({ type: "worktree-removed", payload: { branchDeleted: false, discarded: false } });
      }
      return this.commit(id, events);
    });
  }

  /** Brings an archived thread back, recreating its worktree from its branch when needed. */
  restore(id: string): Promise<Thread> {
    return this.serial(id, async () => {
      const t = this.get(id);
      if (t.status !== "archived") return t;
      if (t.discarded || !t.branch) throw new ThreadError("This thread was discarded; its branch is gone.");
      const events: NewEvent[] = [];
      if (!t.worktreePath || !(await exists(t.worktreePath))) {
        if (!(await this.git.branchExists(this.repoRoot, t.branch))) {
          throw new ThreadError(`Branch ${t.branch} no longer exists, so the worktree cannot be recreated.`);
        }
        const dir = path.join(this.store.worktreeRoot, id);
        await this.git.pruneWorktrees(this.repoRoot).catch(() => undefined);
        try {
          await this.git.addWorktreeForBranch(this.repoRoot, dir, t.branch);
        } catch (err) {
          throw new ThreadError(`Could not recreate the worktree: ${err instanceof GitError ? err.stderr.trim() : String(err)}`);
        }
        events.push({ type: "worktree-restored", payload: { worktreePath: dir } });
      }
      events.push({ type: "status-changed", payload: { status: "idle" } });
      return this.commit(id, events);
    });
  }

  /**
   * Throws the thread's work away: force-removes the worktree and deletes its branch. The UI
   * only calls this after the user confirms; the log and summary are kept for history.
   */
  discard(id: string): Promise<Thread> {
    return this.serial(id, async () => {
      const t = this.get(id);
      if (t.status === "running" || t.status === "awaiting-approval") {
        throw new ThreadError("Stop the thread's turn before discarding it.");
      }
      if (t.worktreePath && (await exists(t.worktreePath))) {
        await this.git.removeWorktree(this.repoRoot, t.worktreePath, true);
      }
      await this.git.pruneWorktrees(this.repoRoot).catch(() => undefined);
      let branchDeleted = t.branch === null;
      if (t.branch && (await this.git.branchExists(this.repoRoot, t.branch))) {
        await this.git.deleteBranch(this.repoRoot, t.branch, true);
        branchDeleted = true;
      } else if (t.branch) {
        branchDeleted = true;
      }
      const events: NewEvent[] = [{ type: "worktree-removed", payload: { branchDeleted, discarded: true } }];
      if (t.status !== "archived") events.unshift({ type: "status-changed", payload: { status: "archived" } });
      return this.commit(id, events);
    });
  }

  async events(id: string) {
    return this.store.readEvents(id);
  }

  /** Appends events, folds them into the snapshot, then saves the snapshot. */
  private async commit(id: string, events: NewEvent[]): Promise<Thread> {
    let thread = this.threads.get(id) ?? null;
    for (const e of events) {
      const full = { ...e, v: 1, ts: this.now().toISOString(), threadId: id } as ThreadEvent;
      await this.store.appendEvent(full);
      thread = applyEvent(thread, full);
    }
    if (!thread) throw new ThreadError("Thread state could not be rebuilt.");
    await this.store.saveThread(thread);
    this.threads.set(id, thread);
    return thread;
  }

  private serial<T>(id: string, task: () => Promise<T>): Promise<T> {
    return this.lock.run(id, task);
  }

  private async uniqueId(base: string): Promise<string> {
    const taken = new Set(await this.store.listThreadIds());
    for (let n = 1; ; n++) {
      const id = n === 1 ? base : `${base.slice(0, 40)}-${n}`;
      if (taken.has(id)) continue;
      if (await this.git.branchExists(this.repoRoot, `ac/${id}`)) continue;
      if (await exists(path.join(this.store.worktreeRoot, id))) continue;
      return id;
    }
  }
}

