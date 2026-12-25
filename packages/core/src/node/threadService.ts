import * as path from "node:path";
import { count, slugify } from "../ids";
import { applyEvent, hasTurnInProgress, replay } from "../reduce";
import type { ModelChoice } from "../models";
import type { MergeResult } from "../protocol";
import type { AgentId, MergeStrategy, Thread, ThreadEvent } from "../schema";
import { exists, isAmongFolders, KeyedQueue } from "./fsutil";
import { Git, GitError } from "./git";
import { TurnLeases } from "./lease";
import { mergePreflight, type Preflight } from "./review";
import type { Store } from "./store";

/** `Omit` applied to each member of a union, so the result stays a discriminated union. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** An event as the service builds it, before it stamps the version, time and thread id. */
export type NewEvent = DistributiveOmit<ThreadEvent, "v" | "ts" | "threadId">;

export interface MergeOptions {
  strategy: MergeStrategy;
  message: string;
  removeWorktree: boolean;
  deleteBranch: boolean;
  archive: boolean;
}

/** Lock key for thread creation. Contains a colon, so it can never collide with a thread id. */
const CREATE_LOCK = ":create";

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

  private readonly repoRoot: string;
  private readonly from: string;
  /** Folder new worktrees are created in, one subfolder per thread. */
  readonly worktreeRoot: string;
  private readonly git: Git;
  private readonly now: () => Date;
  /** Which window runs each thread's turn, shared by every window on this project. */
  readonly leases: TurnLeases;
  /** How far into each log this window has read, in bytes, to pick up other windows' writes. */
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly store: Store,
    opts: {
      repoRoot: string;
      worktreeRoot: string;
      /** The checkout this window opened (the main folder or a linked worktree); new threads branch from it. */
      from?: string | undefined;
      git?: Git;
      now?: () => Date;
      leases?: TurnLeases;
    },
  ) {
    this.repoRoot = opts.repoRoot;
    this.from = opts.from ?? opts.repoRoot;
    this.worktreeRoot = opts.worktreeRoot;
    this.git = opts.git ?? new Git();
    this.now = opts.now ?? (() => new Date());
    this.leases = opts.leases ?? new TurnLeases(path.join(store.root, "live"));
  }

  /**
   * Rebuilds every thread by replaying its log. The snapshot file is only used when the log is
   * missing or unreadable, and is repaired when it disagrees with the replay.
   */
  async load(): Promise<Thread[]> {
    const next = new Map<string, Thread>();
    this.seen.clear();
    for (const id of await this.store.listThreadIds()) {
      const { records, end } = await this.store.readEventsFrom(id, 0);
      const replayed = replay(records);
      const snapshot = await this.store.readThread(id);
      const thread = replayed ?? snapshot;
      if (!thread) continue;
      if (replayed && JSON.stringify(replayed) !== JSON.stringify(snapshot)) await this.store.saveThread(replayed);
      next.set(id, thread);
      this.seen.set(id, end);
    }
    this.threads = next;
    // A turn cannot outlive the window running it: its agent process went with it. A turn that
    // another open window is running is that window's, and stays as it is.
    await this.settleOrphans("VS Code closed while this turn was running.");
    return this.list();
  }

  /**
   * Marks interrupted every turn that no live window is running: not this one, and no other
   * window holds its lease. Returns each thread it settled, or found finished after all, with
   * the events that are new to this window. Run on load, and again whenever a turn another
   * window was running may have lost its window.
   */
  async settleOrphans(
    reason = "The VS Code window running this turn closed.",
  ): Promise<{ id: string; events: ThreadEvent[] }[]> {
    const settled: { id: string; events: ThreadEvent[] }[] = [];
    for (const t of this.list()) {
      if (!hasTurnInProgress(t) || this.leases.holds(t.id)) continue;
      if (await this.leases.elsewhere(t.id)) continue;
      const done = await this.serial(t.id, async () => {
        // Look again inside the queue: the turn may have finished, or this window taken it, meanwhile.
        const missed = await this.catchUp(t.id);
        const now = this.threads.get(t.id);
        if (!now || !hasTurnInProgress(now) || this.leases.holds(t.id)) return missed;
        const end = await this.commitAll(t.id, [{ type: "turn-complete", payload: { turnId: null, status: "interrupted", error: reason } }]);
        return [...missed, ...end.events];
      });
      if (done.length) settled.push({ id: t.id, events: done });
    }
    return settled;
  }

  /**
   * Reads what other windows added to the thread's log since this window last looked, and
   * returns those events. A thread created in another window is picked up the same way.
   */
  sync(id: string): Promise<ThreadEvent[]> {
    return this.serial(id, () => this.catchUp(id));
  }

  /** Picks up threads that other windows created since the last look. Returns their ids. */
  async syncNew(): Promise<string[]> {
    const found: string[] = [];
    for (const id of await this.store.listThreadIds()) {
      if (this.threads.has(id)) continue;
      if ((await this.sync(id)).length) found.push(id);
    }
    return found;
  }

  /** The other window running this thread's turn, when it is one. */
  async runningElsewhere(id: string): Promise<boolean> {
    const t = this.threads.get(id);
    if (!t || !hasTurnInProgress(t)) return false;
    return (await this.leases.elsewhere(id)) !== null;
  }

  /** Applies the log's lines past what this window has read. Returns the events it found. */
  private async catchUp(id: string): Promise<ThreadEvent[]> {
    const tail = await this.store.readEventsFrom(id, this.seen.get(id) ?? 0);
    this.seen.set(id, tail.end);
    if (!tail.records.length && !tail.reset) return [];
    // The log was replaced (shorter than what was read): rebuild from it alone.
    let thread = tail.reset ? null : (this.threads.get(id) ?? null);
    for (const e of tail.records) thread = applyEvent(thread, e);
    if (!thread) return [];
    this.threads.set(id, thread);
    return tail.records;
  }

  /** Refuses when another window is running the thread's turn. Call inside the thread's queue. */
  private async assertHere(id: string): Promise<void> {
    await this.catchUp(id);
    if (await this.leases.elsewhere(id)) {
      throw new ThreadError("This thread is working in another VS Code window. Wait for it to finish there.");
    }
  }

  list(): Thread[] {
    return [...this.threads.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  has(id: string): boolean {
    return this.threads.has(id);
  }

  get(id: string): Thread {
    const t = this.threads.get(id);
    if (!t) throw new ThreadError("That thread no longer exists.");
    return t;
  }

  async create(input: { name: string; agent: AgentId; model?: ModelChoice | null | undefined }): Promise<Thread> {
    const name = input.name.trim();
    if (!name) throw new ThreadError("Give the thread a name.");
    return this.lock.run(CREATE_LOCK, async () => {
      if (!(await this.git.hasCommits(this.repoRoot))) {
        throw new ThreadError("This repository has no commits yet. Make a first commit, then start a thread.");
      }
      const baseBranch = await this.startingBranch();
      if (!baseBranch) {
        throw new ThreadError("This folder is on a detached commit, not a branch. Check out a branch, then create a thread.");
      }
      const id = await this.uniqueId(slugify(name));
      const branch = `ac/${id}`;
      const worktreePath = path.join(this.worktreeRoot, id);
      try {
        await this.git.addWorktree(this.repoRoot, worktreePath, branch, baseBranch);
      } catch (err) {
        throw new ThreadError(`Could not create the worktree: ${gitMessage(err)}`);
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
        model: input.model ?? null,
        usage: null,
        pendingApprovals: [],
        note: null,
        merged: null,
        createdAt: at,
        updatedAt: at,
      };
      // In the thread's queue, so a look for other windows' threads does not read it half-made.
      return this.serial(id, () => this.commit(id, [{ type: "thread-created", payload: thread }]));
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

  /** Picks the thread's model, from its next message on. */
  setModel(id: string, model: ModelChoice | null): Promise<Thread> {
    return this.serial(id, () => this.commit(id, [{ type: "model-changed", payload: { model } }]));
  }

  /**
   * Archives a thread: keeps its log and branch, and removes its worktree only when that is
   * safe. A worktree with uncommitted changes is kept, and the thread says why.
   */
  archive(id: string): Promise<Thread> {
    return this.serial(id, async () => {
      await this.assertHere(id);
      const t = this.get(id);
      if (t.status === "archived") return t;
      if (hasTurnInProgress(t)) throw new ThreadError("Stop the thread's turn before archiving it.");
      const events: NewEvent[] = [{ type: "status-changed", payload: { status: "archived" } }];
      if (t.worktreePath && (await exists(t.worktreePath))) {
        let keep: string | null = null;
        try {
          if (await this.git.isDirty(t.worktreePath)) keep = "Its copy has uncommitted changes, so it was kept.";
          else await this.git.removeWorktree(this.repoRoot, t.worktreePath);
        } catch (err) {
          keep = `git would not remove its copy, so it was kept: ${gitMessage(err)}`;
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
        const dir = path.join(this.worktreeRoot, id);
        await this.git.pruneWorktrees(this.repoRoot).catch(() => undefined);
        try {
          await this.git.addWorktreeForBranch(this.repoRoot, dir, t.branch);
        } catch (err) {
          throw new ThreadError(`Could not recreate the worktree: ${gitMessage(err)}`);
        }
        events.push({ type: "worktree-restored", payload: { worktreePath: dir } });
      }
      events.push({ type: "status-changed", payload: { status: "idle" } });
      return this.commit(id, events);
    });
  }

  /**
   * Throws the thread's work away: force-removes the worktree and deletes its branch. The UI
   * only calls this after the user confirms; the log is kept for history.
   *
   * Whatever git actually did is recorded before any error is reported, so the log never
   * claims a worktree that is gone, or loses track of a branch that is still there.
   */
  discard(id: string): Promise<Thread> {
    return this.serial(id, async () => {
      await this.assertHere(id);
      const t = this.get(id);
      if (t.discarded) return t;
      if (hasTurnInProgress(t)) throw new ThreadError("Stop the thread's turn before discarding it.");
      if (!t.worktreePath && !t.branch) throw new ThreadError("There is nothing left to discard: this thread's copy and branch are gone already.");
      if (t.worktreePath && (await exists(t.worktreePath))) {
        await this.git.removeWorktree(this.repoRoot, t.worktreePath, true);
      }
      await this.git.pruneWorktrees(this.repoRoot).catch(() => undefined);

      let branchError: unknown = null;
      if (t.branch && (await this.git.branchExists(this.repoRoot, t.branch))) {
        await this.git.deleteBranch(this.repoRoot, t.branch, true).catch((err: unknown) => {
          branchError = err;
        });
      }
      const events: NewEvent[] = [
        { type: "worktree-removed", payload: { branchDeleted: branchError === null, discarded: true } },
      ];
      if (t.status !== "archived") events.unshift({ type: "status-changed", payload: { status: "archived" } });
      const discarded = await this.commit(id, events);

      if (branchError !== null) {
        throw new ThreadError(
          `Its copy was removed, but git would not delete branch ${t.branch}: ${gitMessage(branchError)}`,
        );
      }
      return discarded;
    });
  }

  async events(id: string) {
    return this.store.readEvents(id);
  }

  /** Stores what an agent did (or what the user said to it), in order, one thread at a time. */
  record(id: string, events: NewEvent[]): Promise<{ thread: Thread; events: ThreadEvent[] }> {
    return this.serial(id, async () => {
      this.get(id);
      return this.commitAll(id, events);
    });
  }

  /**
   * The thread's worktree, recreated from its branch when cleanup removed it. Used before an
   * agent turn, so a thread whose worktree was cleaned up can keep going.
   */
  ensureWorktree(id: string): Promise<{ thread: Thread; events: ThreadEvent[] }> {
    return this.serial(id, async () => {
      const t = this.get(id);
      if (t.worktreePath && (await exists(t.worktreePath))) return { thread: t, events: [] };
      if (!t.branch || !(await this.git.branchExists(this.repoRoot, t.branch))) {
        throw new ThreadError("This thread's branch is gone, so it has nothing to work on. Start a new thread to keep going.");
      }
      const dir = path.join(this.worktreeRoot, id);
      await this.git.pruneWorktrees(this.repoRoot).catch(() => undefined);
      try {
        await this.git.addWorktreeForBranch(this.repoRoot, dir, t.branch);
      } catch (err) {
        throw new ThreadError(`Could not recreate the worktree: ${gitMessage(err)}`);
      }
      return this.commitAll(id, [{ type: "worktree-restored", payload: { worktreePath: dir } }]);
    });
  }

  /**
   * The branch a new thread starts from: whatever this window's checkout has checked out. A
   * window opened on one of this project's thread worktrees starts from the main folder instead,
   * so threads never branch off another thread. Null when that checkout is on a detached
   * commit, which a thread could never merge back into.
   */
  async startingBranch(): Promise<string | null> {
    const from = this.from !== this.repoRoot && (await this.isThreadWorktree(this.from)) ? this.repoRoot : this.from;
    return this.git.branchName(from);
  }

  /** The checks before a merge, and the folder it would land in. */
  preflight(id: string): Promise<Preflight> {
    return mergePreflight(this.git, this.repoRoot, this.get(id), { skip: this.worktreePaths() });
  }

  private isThreadWorktree(dir: string): Promise<boolean> {
    return isAmongFolders(dir, this.worktreePaths());
  }

  private worktreePaths(): (string | null)[] {
    return this.list().map((t) => t.worktreePath);
  }

  /**
   * Merges the thread's branch into its base branch, in the folder that has the base branch
   * checked out (the main folder, or the linked worktree the thread was started from).
   * Uncommitted work in the worktree is committed to the thread's branch first. Conflicts are
   * found before anything is touched; if git still stops, the merge is undone, so the base
   * branch is left exactly as it was.
   */
  merge(id: string, opts: MergeOptions): Promise<{ result: MergeResult; events: ThreadEvent[] }> {
    return this.serial(id, async () => {
      await this.assertHere(id);
      const t = this.get(id);
      const fail = (message: string, conflicts: string[] = [], output = "") => ({
        result: { ok: false as const, message, output: output.trim() || null, conflicts },
        events: [] as ThreadEvent[],
      });
      /** Git said no. Only the user can tell it who they are, so that has its own words and no output to hand on. */
      const refused = async (message: string, output: string, conflicts: string[] = []) =>
        (await this.git.knowsUser(this.repoRoot))
          ? fail(message, conflicts, output)
          : fail("Git needs your name and email. Set user.name and user.email with git config, then merge again.");
      const pre = await this.preflight(id);
      if (pre.blocking) return fail(pre.blocking.detail ?? pre.blocking.label);
      const into = pre.target as string; // Set whenever nothing blocks: a missing target fails a check.
      if (pre.conflicts.length) return fail(`Merge stopped: ${count(pre.conflicts.length, "conflict")} with ${t.baseBranch}.`, pre.conflicts);
      const branch = t.branch as string;
      const live = t.worktreePath !== null && (await exists(t.worktreePath));

      if (pre.dirty && t.worktreePath) {
        try {
          await this.git.commitAll(t.worktreePath, opts.message);
        } catch (err) {
          return refused("The thread's changes could not be committed.", gitMessage(err));
        }
        const again = await this.git.mergeConflicts(this.repoRoot, t.baseBranch, branch);
        if (again?.length) return fail(`Merge stopped: ${count(again.length, "conflict")} with ${t.baseBranch}.`, again);
      }

      const tip = await this.git.revParse(this.repoRoot, branch);
      const files = (await this.git.run(this.repoRoot, ["diff", "--name-only", `${t.baseBranch}...${branch}`]))
        .split("\n")
        .filter(Boolean).length;
      const args =
        opts.strategy === "squash" ? ["merge", "--squash", branch] : ["merge", "--no-ff", "-m", opts.message, branch];
      const merged = await this.git.exec(into, args);
      if (merged.code !== 0) {
        const conflicts = (await this.git.status(into, false).catch(() => []))
          .filter((l) => /^(UU|AA|DD|AU|UA|DU|UD) /.test(l))
          .map((l) => l.slice(3));
        await this.git.exec(into, opts.strategy === "squash" ? ["reset", "--merge"] : ["merge", "--abort"]);
        return refused("Git stopped the merge.", merged.stderr || merged.stdout, conflicts);
      }
      if (opts.strategy === "squash") {
        // Squashed in before: the branch still counts as ahead, though main has all of it.
        if ((await this.git.exec(into, ["diff", "--cached", "--quiet"])).code === 0) {
          return fail(`The thread has no changes that ${t.baseBranch} does not already have.`);
        }
        const committed = await this.git.exec(into, ["commit", "-q", "-m", opts.message]);
        if (committed.code !== 0) {
          await this.git.exec(into, ["reset", "--merge"]);
          return refused("The merge could not be committed.", committed.stderr || committed.stdout);
        }
      }
      const commit = await this.git.revParse(into, "HEAD");
      const events: NewEvent[] = [
        { type: "merged", payload: { commit, into: t.baseBranch, strategy: opts.strategy, files, tip } },
      ];

      let worktreeRemoved = false;
      let branchDeleted = false;
      if (opts.removeWorktree && live && t.worktreePath) {
        worktreeRemoved = await this.git
          .removeWorktree(this.repoRoot, t.worktreePath)
          .then(() => true)
          .catch(() => false);
        if (worktreeRemoved && opts.deleteBranch) {
          // Squash merges leave the branch "unmerged" as far as git knows, but its tip is in the commit just made.
          branchDeleted = await this.git
            .deleteBranch(this.repoRoot, branch, true)
            .then(() => true)
            .catch(() => false);
        }
        if (worktreeRemoved) {
          events.push({ type: "worktree-removed", payload: { branchDeleted, discarded: false, reason: "merged" } });
        }
      }
      if (opts.archive) events.push({ type: "status-changed", payload: { status: "archived" } });
      const done = await this.commitAll(id, events);
      return {
        result: { ok: true, commit, strategy: opts.strategy, into: t.baseBranch, worktreeRemoved, branchDeleted, archived: opts.archive },
        events: done.events,
      };
    });
  }

  /**
   * Removes a thread's worktree to free space, keeping the thread and its branch so the
   * worktree can come back. Refuses while the agent is working or when there are changes.
   */
  removeWorktree(
    id: string,
    opts: { reason: string; deleteMergedBranch: boolean },
  ): Promise<{ thread: Thread; events: ThreadEvent[] }> {
    return this.serial(id, async () => {
      await this.assertHere(id);
      const t = this.get(id);
      if (hasTurnInProgress(t)) throw new ThreadError(`${t.name} is working, so its copy stays.`);
      if (!t.worktreePath) return { thread: t, events: [] };
      if (await exists(t.worktreePath)) {
        const changes = await this.git.status(t.worktreePath, true);
        if (changes.length) throw new ThreadError(`${t.name} has ${count(changes.length, "uncommitted file")}, so its copy stays.`);
        try {
          await this.git.removeWorktree(this.repoRoot, t.worktreePath);
        } catch (err) {
          throw new ThreadError(`git would not remove the copy of ${t.name}: ${gitMessage(err)}`);
        }
      } else {
        await this.git.pruneWorktrees(this.repoRoot).catch(() => undefined);
      }
      let branchDeleted = false;
      if (opts.deleteMergedBranch && t.merged && t.branch) {
        const tip = await this.git.revParse(this.repoRoot, t.branch).catch(() => null);
        // Only when the branch has nothing beyond what was merged.
        if (tip === t.merged.tip) {
          branchDeleted = await this.git
            .deleteBranch(this.repoRoot, t.branch, true)
            .then(() => true)
            .catch(() => false);
        }
      }
      return this.commitAll(id, [
        { type: "worktree-removed", payload: { branchDeleted, discarded: false, reason: opts.reason } },
      ]);
    });
  }

  /** Appends events, folds them into the snapshot, then saves the snapshot. */
  private async commit(id: string, events: NewEvent[]): Promise<Thread> {
    return (await this.commitAll(id, events)).thread;
  }

  private async commitAll(id: string, events: NewEvent[]): Promise<{ thread: Thread; events: ThreadEvent[] }> {
    // Another window may have written to this log: build on what is there, not on an old copy.
    const before = await this.catchUp(id);
    let check = this.threads.get(id) ?? null;
    const written: ThreadEvent[] = [];
    for (const e of events) {
      const full = { ...e, v: 1, ts: this.now().toISOString(), threadId: id } as ThreadEvent;
      check = applyEvent(check, full);
      written.push(full);
    }
    if (!check) throw new ThreadError("Thread state could not be rebuilt.");
    for (const e of written) await this.store.appendEvent(e);
    // Read the events back: they come in the log's order, with anything another window
    // appended in between, so every window ends up with the same thread.
    const after = await this.catchUp(id);
    const thread = this.threads.get(id);
    if (!thread) throw new ThreadError("Thread state could not be rebuilt.");
    await this.store.saveThread(thread);
    return { thread, events: [...before, ...after] };
  }


  /** Runs one change to a thread at a time, so its log and snapshot never interleave. */
  private serial<T>(id: string, task: () => Promise<T>): Promise<T> {
    return this.lock.run(id, task);
  }

  /** `base`, or `base-2`, `base-3`… when a log, branch or folder already uses the name. */
  private async uniqueId(base: string): Promise<string> {
    const taken = new Set(await this.store.listThreadIds());
    for (let n = 1; ; n++) {
      const id = n === 1 ? base : `${base}-${n}`;
      if (taken.has(id)) continue;
      if (await this.git.branchExists(this.repoRoot, `ac/${id}`)) continue;
      if (await exists(path.join(this.worktreeRoot, id))) continue;
      return id;
    }
  }
}

/** git's own explanation of a failure, which is what the user needs to see. */
function gitMessage(err: unknown): string {
  if (err instanceof GitError) return err.stderr.trim();
  return err instanceof Error ? err.message : String(err);
}
