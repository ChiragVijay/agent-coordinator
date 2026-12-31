import * as path from "node:path";
import { commitMessage, count, messageOf, slugify } from "../ids";
import { applyEvent, hasTurnInProgress, replay } from "../reduce";
import type { ModelChoice } from "../models";
import type { MergeResult } from "../protocol";
import { setupWaits, startsWithSetup } from "../queue";
import { type AgentId, type Editor, hasCopy, hasSetup, type MergeStrategy, NO_SETUP, type Place, type Queued, type Setup, type SetupState, TAKEN_BACK, type Thread, type ThreadEvent } from "../schema";
import { exists, isAmongFolders, KeyedQueue } from "./fsutil";
import { Git, GitError } from "./git";
import { TurnLeases } from "./lease";
import { mergePreflight, type Preflight } from "./review";
import { setUpWorktree } from "./setup";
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

/** Why a setup is cut short: the window closes, and it starts over when the project is open again. */
export const CLOSING = "closing";

/** Lock key for thread creation. Contains a colon, so it can never collide with a thread id. */
const CREATE_LOCK = ":create";

export class ThreadError extends Error {}

/**
 * Creates and manages threads. Every change is first appended to the thread's event log and
 * then folded into its snapshot, so the log is always the source of truth.
 *
 * Safety: worktrees are only removed with `git worktree remove` (which refuses when there are
 * changes); the forced path is reserved for an explicit Discard.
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
  private readonly setup: () => Promise<Setup>;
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
      setup?: () => Promise<Setup>;
    },
  ) {
    this.repoRoot = opts.repoRoot;
    this.from = opts.from ?? opts.repoRoot;
    this.worktreeRoot = opts.worktreeRoot;
    this.git = opts.git ?? new Git();
    this.now = opts.now ?? (() => new Date());
    this.setup = opts.setup ?? (async () => NO_SETUP);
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

  /** Whether another window is running this thread's turn, or setting up its copy for one. */
  async runningElsewhere(id: string): Promise<boolean> {
    const t = this.threads.get(id);
    if (!t || !(hasTurnInProgress(t) || startsWithSetup(t))) return false;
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
      throw new ThreadError("This task is working in another VS Code window. Wait for it to finish there.");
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
    if (!t) throw new ThreadError("That task no longer exists.");
    return t;
  }

  /**
   * Creates a thread. One that is `queued` with its first message gets its copy of the repo when
   * it starts, from what is merged by then.
   */
  async create(input: {
    name: string;
    agent: AgentId;
    model?: ModelChoice | null | undefined;
    place?: Place | undefined;
    queued?: Queued | null | undefined;
  }): Promise<Thread> {
    const name = input.name.trim();
    if (!name) throw new ThreadError("Give the task a name.");
    const place = input.place ?? "auto";
    const queued = input.queued ?? null;
    return this.lock.run(CREATE_LOCK, async () => {
      const base = hasCopy({ place }) ? await this.baseForCopy() : ((await this.startingBranch()) ?? "");
      const id = await this.uniqueId(slugify(name));
      const copy = hasCopy({ place }) && !queued ? await this.newCopy(id, base) : null;
      const at = this.now().toISOString();
      const thread: Thread = {
        id,
        name,
        agent: input.agent,
        status: "idle",
        place,
        queued,
        askedBy: "user",
        said: null,
        worktreePath: copy?.worktreePath ?? null,
        branch: copy?.branch ?? null,
        baseBranch: base,
        setup: copy?.setup ?? null,
        agentSessionId: null,
        keptReason: null,
        discarded: false,
        model: input.model ?? null,
        usage: null,
        pendingApprovals: [],
        limited: null,
        resume: { auto: null, tries: 0 },
        note: null,
        markedDone: false,
        merged: null,
        createdAt: at,
        updatedAt: at,
      };
      // In the thread's queue, so a look for other windows' threads does not read it half-made.
      return this.serial(id, () => this.commit(id, [{ type: "thread-created", payload: thread }]));
    });
  }

  /** The branch a new copy starts from. Without a commit or a branch there is nothing to copy, or to merge into. */
  private async baseForCopy(): Promise<string> {
    if (!(await this.git.hasCommits(this.repoRoot))) {
      throw new ThreadError("This repository has no commits yet. Make a first commit, then start a task.");
    }
    const base = await this.startingBranch();
    if (!base) throw new ThreadError("This folder is on a detached commit, not a branch. Check out a branch, then start the task.");
    return base;
  }

  private async newCopy(id: string, baseBranch: string): Promise<{ worktreePath: string; branch: string; baseBranch: string; setup: SetupState | null }> {
    const branch = `ac/${id}`;
    const worktreePath = await this.freeFolder(id);
    // Before git makes anything: when this fails, nothing is left behind that the log does not know of.
    const setup = await this.setupDue();
    try {
      await this.git.addWorktree(this.repoRoot, worktreePath, branch, baseBranch);
    } catch (err) {
      throw new ThreadError(`Could not create the worktree: ${gitMessage(err)}`);
    }
    return { worktreePath, branch, baseBranch, setup };
  }

  /** Makes the copy again from the thread's branch, which is there. */
  private async remakeCopy(id: string, branch: string): Promise<NewEvent> {
    const setup = await this.setupDue();
    await this.git.pruneWorktrees(this.repoRoot).catch(() => undefined);
    const worktreePath = await this.freeFolder(id);
    try {
      await this.git.addWorktreeForBranch(this.repoRoot, worktreePath, branch);
    } catch (err) {
      throw new ThreadError(`Could not recreate the worktree: ${gitMessage(err)}`);
    }
    return { type: "worktree-restored", payload: { worktreePath, setup } };
  }

  /** Where a thread's copy goes. Another folder when some of an earlier copy could not be deleted. */
  private async freeFolder(id: string): Promise<string> {
    for (let n = 1; ; n++) {
      const dir = path.join(this.worktreeRoot, n === 1 ? id : `${id}-${n}`);
      if (!(await exists(dir))) return dir;
    }
  }

  /** Whether the thread's copy is there to work in. */
  private async hasFolder(t: Thread): Promise<boolean> {
    return t.worktreePath !== null && (await this.git.hasWorktree(this.repoRoot, t.worktreePath));
  }

  /** Decided when a copy is made: a setup the user chooses later does not run where an agent has worked. */
  private async setupDue(): Promise<SetupState | null> {
    return hasSetup(await this.setup()) ? "due" : null;
  }

  /**
   * Sets up the thread's copy, which takes as long as the user's command does, and keeps how it
   * went. The thread's `setup` is null afterwards when it can go on. When `signal` is aborted with
   * `CLOSING`, nothing is kept, and the setup is still due.
   */
  async setUp(
    id: string,
    opts: { how: "auto" | "confirmed" | "skip"; signal: AbortSignal; output(text: string): void },
  ): Promise<{ thread: Thread; events: ThreadEvent[] }> {
    const { how, signal, output } = opts;
    const t = this.get(id);
    if (how === "skip") return this.record(id, [{ type: "setup", payload: { result: "skipped", note: null } }]);
    let asks = false;
    let problem: string | null = null;
    try {
      const setup = await this.setup();
      // Its commits can change what the command runs, such as an install script, and that is outside the agent's sandbox.
      asks = !!setup.command && how === "auto" && !!(await this.git.commitsAhead(this.repoRoot, t.baseBranch, t.branch as string).catch(() => 1));
      if (!asks) problem = await setUpWorktree({ git: this.git, from: this.repoRoot, to: t.worktreePath as string, setup, signal, output });
    } catch (err) {
      // Kept like any other failure. A setup that is still due would start over at once, and fail again.
      problem = `The setup could not run: ${gitMessage(err)}`;
    }
    if (asks) {
      return this.record(id, [{ type: "setup", payload: { result: "asks", note: "This task has commits of its own, and the setup command could run code from them." } }]);
    }
    if (signal.reason === CLOSING) return { thread: t, events: [] };
    const note = signal.aborted ? "Setup was stopped." : problem;
    output(`${note ?? "Setup is done."}\n`);
    return this.record(id, [{ type: "setup", payload: { result: note ? "failed" : "done", note } }]);
  }

  /** Keeps a message until the thread can take it. One that waits already goes first. */
  queue(id: string, message: Queued): Promise<{ thread: Thread; events: ThreadEvent[] }> {
    return this.serial(id, async () => {
      const missed = await this.catchUp(id);
      const t = this.get(id);
      if (t.status === "archived") throw new ThreadError(`${t.name} is archived. Restore it before sending it a message.`);
      if (t.merged) throw new ThreadError("This task was merged. Start a new task to keep going.");
      const text = joined(t.queued?.text, message.text);
      const after = message.after ?? t.queued?.after ?? null;
      const done = await this.commitAll(id, [{ type: "queued", payload: { ...message, text, after } }]);
      // Just before this was written, another window sent the one that waited or took it back, so it must
      // not come along again, or added to it, which must not be lost.
      const ours = done.events.findLastIndex((e) => e.type === "queued" && e.payload.text === text);
      const last = done.events.slice(0, ours).findLast((e) => e.type === "user-message" || e.type === "queued");
      const waits = last?.type === "queued" && last.payload.text ? last.payload : null;
      if (!last || waits?.text === t.queued?.text || done.thread.queued?.text !== text) return { thread: done.thread, events: [...missed, ...done.events] };
      const again = await this.commitAll(id, [{ type: "queued", payload: { ...message, text: joined(waits?.text, message.text), after: message.after ?? waits?.after ?? null } }]);
      return { thread: again.thread, events: [...missed, ...done.events, ...again.events] };
    });
  }

  /**
   * Writes down that the agent gets its next message now: all that waits by then, then what the user
   * `typed`, or `known` when neither is there. `tell` hears that text before it is written, so the
   * agent gets all of it even if writing it fails. `then` comes right after it in the log. The caller has
   * the thread's lease, so nobody else sends it.
   */
  say(
    id: string,
    message: { typed: string | null; known: string; by: Editor; tell(text: string): void },
    then: NewEvent[] = [],
  ): Promise<{ thread: Thread; events: ThreadEvent[] }> {
    return this.serial(id, async () => {
      const missed = await this.catchUp(id);
      const { queued } = this.get(id);
      const text = joined(queued?.text, message.typed) || message.known;
      message.tell(text);
      const done = await this.commitAll(id, [{ type: "user-message", payload: { text, by: queued?.by ?? message.by } }, ...then]);
      const events = [...missed, ...done.events];
      // Another window added to what waited just before this was written, so it is not in there. It comes next.
      const ours = done.events.findLastIndex((e) => e.type === "user-message" && e.payload.text === text);
      const late = done.events.slice(0, ours).findLast((e) => e.type === "queued");
      if (late?.type !== "queued" || !late.payload.text) return { thread: done.thread, events };
      const before = queued ? `${queued.text}\n\n` : "";
      const added = late.payload.text.startsWith(before) ? late.payload.text.slice(before.length) : late.payload.text;
      const again = await this.commitAll(id, [{ type: "queued", payload: { text: joined(added, done.thread.queued?.text), by: late.payload.by, after: null } }]);
      return { thread: again.thread, events: [...events, ...again.events] };
    });
  }

  /**
   * Takes back the message that waits, and returns its text. Null when none waits any more. The
   * caller has the thread's lease, so nobody sends it meanwhile. `inTurn`: only while the turn that
   * it waits for is still under way.
   */
  takeBack(id: string, inTurn: boolean): Promise<{ text: string | null; events: ThreadEvent[] }> {
    return this.serial(id, async () => {
      const missed = await this.catchUp(id);
      const t = this.get(id);
      if (!t.queued || (inTurn && !hasTurnInProgress(t))) return { text: null, events: missed };
      const { text, by } = t.queued;
      const events: NewEvent[] = [{ type: "queued", payload: TAKEN_BACK(id, by) }];
      // The user was asked how to go on with this message. The next one sets up the copy afresh.
      if (setupWaits(t)) events.unshift({ type: "setup", payload: { result: "due", note: null } });
      const done = await this.commitAll(id, events);
      // Another window can have added to it just before. What it adds from here on waits on its own (see `queue`).
      const back = done.events.findLastIndex((e) => e.type === "queued" && !e.payload.text);
      const last = done.events.slice(0, back).findLast((e) => e.type === "queued");
      return { text: last?.type === "queued" && last.payload.text ? last.payload.text : text, events: [...missed, ...done.events] };
    });
  }

  rename(id: string, name: string): Promise<Thread> {
    const clean = name.trim();
    if (!clean) return Promise.reject(new ThreadError("Give the task a name."));
    return this.serial(id, async () => {
      if (this.get(id).name === clean) return this.get(id);
      return this.commit(id, [{ type: "thread-renamed", payload: { name: clean } }]);
    });
  }

  /** Settles a thread that waits for the user, without merging or archiving it. */
  markDone(id: string, done: boolean): Promise<Thread> {
    return this.serial(id, async () => {
      await this.catchUp(id);
      const t = this.get(id);
      if (hasTurnInProgress(t)) throw new ThreadError(`${t.name} is working. Stop it before marking it as done.`);
      return t.markedDone === done ? t : this.commit(id, [{ type: "marked-done", payload: { done } }]);
    });
  }

  /** Whether the thread goes on by itself once the plan resets. Null when it is not paused any more. */
  setAutoResume(id: string, on: boolean): Promise<{ thread: Thread; events: ThreadEvent[] } | null> {
    return this.serial(id, async () => {
      const missed = await this.catchUp(id);
      if (!this.get(id).limited) return missed.length ? { thread: this.get(id), events: missed } : null;
      const done = await this.commitAll(id, [{ type: "auto-resume", payload: { on } }]);
      return { thread: done.thread, events: [...missed, ...done.events] };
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
      if (hasTurnInProgress(t)) throw new ThreadError("Stop the task before archiving it.");
      const events: NewEvent[] = [{ type: "status-changed", payload: { status: "archived" } }];
      const removed: NewEvent = { type: "worktree-removed", payload: { branchDeleted: false, discarded: false } };
      if (t.worktreePath && (await this.hasFolder(t))) {
        try {
          if (await this.git.isDirty(t.worktreePath)) events.push(kept("Its copy has uncommitted changes, so it was kept."));
          else {
            await this.git.removeWorktree(this.repoRoot, t.worktreePath);
            events.push(removed, ...(await leftover(t.worktreePath)));
          }
        } catch (err) {
          events.push(kept(`git would not remove its copy, so it was kept: ${gitMessage(err)}`));
        }
      } else if (t.worktreePath) {
        await this.git.pruneWorktrees(this.repoRoot).catch(() => undefined);
        events.push(removed, ...(await leftover(t.worktreePath)));
      }
      return this.commit(id, events);
    });
  }

  /** Brings an archived thread back, recreating its worktree from its branch when needed. */
  restore(id: string): Promise<Thread> {
    return this.serial(id, async () => {
      const t = this.get(id);
      if (t.status !== "archived") return t;
      const events: NewEvent[] = [];
      // It works without a copy, or gets a new one when it goes on.
      const without = !hasCopy(t) || (!t.branch && !t.merged && !t.discarded);
      if (!without && (t.discarded || !t.branch)) throw new ThreadError("This task was discarded; its branch is gone.");
      if (!without && t.branch && !(await this.hasFolder(t))) {
        if (!(await this.git.branchExists(this.repoRoot, t.branch))) {
          throw new ThreadError(`Branch ${t.branch} no longer exists, so the worktree cannot be recreated.`);
        }
        events.push(await this.remakeCopy(id, t.branch));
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
      if (hasTurnInProgress(t)) throw new ThreadError("Stop the task before discarding it.");
      if (!t.worktreePath && !t.branch) throw new ThreadError("There is nothing left to discard: this task's copy and branch are gone already.");
      if (t.worktreePath && (await this.hasFolder(t))) await this.git.removeWorktree(this.repoRoot, t.worktreePath, true);
      await this.git.pruneWorktrees(this.repoRoot).catch(() => undefined);

      let branchError: unknown = null;
      if (t.branch && (await this.git.branchExists(this.repoRoot, t.branch))) {
        await this.git.deleteBranch(this.repoRoot, t.branch, true).catch((err: unknown) => {
          branchError = err;
        });
      }
      const events: NewEvent[] = [
        { type: "worktree-removed", payload: { branchDeleted: branchError === null, discarded: true } },
        ...(await leftover(t.worktreePath)),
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
   * The folder the thread's agent works in, before a turn: the user's own, or the thread's copy.
   * A copy is made now for a thread that was queued, and again from its branch when it was cleaned up.
   */
  async prepare(id: string): Promise<{ thread: Thread; events: ThreadEvent[]; cwd: string }> {
    if (!hasCopy(this.get(id))) return { thread: this.get(id), events: [], cwd: await this.checkout() };
    const done = await this.ensureWorktree(id);
    return { ...done, cwd: done.thread.worktreePath as string };
  }

  private ensureWorktree(id: string): Promise<{ thread: Thread; events: ThreadEvent[] }> {
    return this.serial(id, async () => {
      const t = this.get(id);
      if (await this.hasFolder(t)) return { thread: t, events: [] };
      if (!t.branch && !t.merged && !t.discarded) {
        return this.commitAll(id, [{ type: "worktree-created", payload: await this.newCopy(id, await this.baseForCopy()) }]);
      }
      if (!t.branch || !(await this.git.branchExists(this.repoRoot, t.branch))) {
        throw new ThreadError("This task's branch is gone, so it has nothing to work on. Start a new task to keep going.");
      }
      return this.commitAll(id, [await this.remakeCopy(id, t.branch)]);
    });
  }

  /**
   * The user's own folder: the checkout this window opened. A window opened on one of this
   * project's thread worktrees uses the main folder instead, so threads never branch off, or
   * write into, another thread's copy.
   */
  async checkout(): Promise<string> {
    return this.from !== this.repoRoot && (await this.isThreadWorktree(this.from)) ? this.repoRoot : this.from;
  }

  /** The branch a new thread starts from. Null on a detached commit, which it could never merge back into. */
  async startingBranch(): Promise<string | null> {
    return this.git.branchName(await this.checkout());
  }

  /** The checks before a merge, and the folder it would land in. */
  async preflight(id: string): Promise<Preflight> {
    return mergePreflight(this.git, this.repoRoot, this.get(id), { skip: this.worktreePaths(), lastTurn: await this.lastTurn(id) });
  }

  /** What the thread's work is committed with, unless the user writes something else. */
  async commitMessage(id: string): Promise<string> {
    const { records } = await this.store.readEvents(id);
    const asked = records.find((e) => e.type === "user-message");
    return commitMessage(this.get(id).name, asked?.type === "user-message" ? asked.payload.text : "");
  }

  /** When the agent last finished a turn, neither stopped nor failed, in ms. 0 when it never did. */
  private async lastTurn(id: string): Promise<number> {
    const { records } = await this.store.readEvents(id);
    const last = records.findLast((e) => e.type === "turn-complete" && e.payload.status === "completed");
    return last ? Date.parse(last.ts) : 0;
  }

  private isThreadWorktree(dir: string): Promise<boolean> {
    return isAmongFolders(dir, this.worktreePaths());
  }

  private worktreePaths(): (string | null)[] {
    return this.list().map((t) => t.worktreePath);
  }

  /**
   * Brings the base branch into the thread's copy, after committing what is there, and leaves the
   * conflicts in the files for the agent. Returns those files; none when there is nothing to resolve.
   * Until they are resolved, `merge` refuses.
   */
  bringBase(id: string): Promise<string[]> {
    return this.serial(id, async () => {
      await this.assertHere(id);
      const t = this.get(id);
      const { branch, baseBranch: base, worktreePath: dir } = t;
      if (t.status !== "idle" || t.queued || t.merged) throw new ThreadError("Wait for the task to finish, or stop it, before fixing its conflicts.");
      if (setupWaits(t)) throw new ThreadError("Its copy is not set up yet. Choose how to go on first.");
      if (!dir || !branch || (await this.git.branchName(dir)) !== branch) throw new ThreadError("Check out the task's branch in its copy first.");
      const stuck = await this.git.cannotCommit(dir);
      if (stuck) throw new ThreadError(stuck);
      const dirty = await this.git.isDirty(dir);
      // Asked before, and not all of it was done.
      const left = await this.git.unresolved(dir, base, dirty ? await this.git.snapshotCommit(dir) : branch, await this.lastTurn(id));
      if (left.length) return left;
      try {
        if (dirty) await this.git.commitResolved(dir, t.name, base, branch);
        // Only ignored files are left out of that commit, and git would overwrite those without a word.
        const inTheWay = await this.git.untrackedAmong(dir, await this.git.addedFiles(dir, branch, base));
        if (inTheWay.length) throw new Error(`it has files that git ignores in the task's copy: ${inTheWay.slice(0, 5).join(", ")}. Move or delete them there, then try again.`);
        return await this.git.mergeIn(dir, base, branch);
      } catch (err) {
        throw new ThreadError(`${base} could not be brought into the task: ${gitMessage(err)}`);
      }
    });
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

      if (live && t.worktreePath && (await this.git.branchName(t.worktreePath)) !== branch) {
        return fail(`Check out ${branch} in the task's copy before merging.`);
      }
      if (pre.dirty && t.worktreePath) {
        try {
          await this.git.commitResolved(t.worktreePath, opts.message, t.baseBranch, branch);
        } catch (err) {
          return refused("The task's changes could not be committed.", gitMessage(err));
        }
        const again = await this.git.mergeConflicts(this.repoRoot, t.baseBranch, branch);
        if (again?.length) return fail(`Merge stopped: ${count(again.length, "conflict")} with ${t.baseBranch}.`, again);
      }

      const tip = await this.git.revParse(this.repoRoot, branch);
      const files = (await this.git.run(this.repoRoot, ["diff", "--name-only", `${t.baseBranch}...${branch}`]))
        .split("\n")
        .filter(Boolean).length;
      if ((await this.git.branchName(into)) !== t.baseBranch) return fail("The destination branch changed. Review the merge again.");
      // `--ff` in case the user's own settings say otherwise, which git refuses together with `--squash`.
      const args = ["merge", "--no-overwrite-ignore", ...(opts.strategy === "squash" ? ["--squash", "--ff"] : ["--no-ff", "-m", opts.message]), branch];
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
          return fail(`The task has no changes that ${t.baseBranch} does not already have.`);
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
        try {
          await this.git.removeWorktree(this.repoRoot, t.worktreePath);
          worktreeRemoved = true;
        } catch (err) {
          events.push(kept(`Copy kept. ${gitMessage(err)}`));
        }
        if (worktreeRemoved && opts.deleteBranch) {
          // Squash merges leave the branch "unmerged" as far as git knows, but its tip is in the commit just made.
          branchDeleted = await this.git
            .deleteBranch(this.repoRoot, branch, true)
            .then(() => true)
            .catch(() => false);
        }
        if (worktreeRemoved) {
          events.push({ type: "worktree-removed", payload: { branchDeleted, discarded: false, reason: "merged" } }, ...(await leftover(t.worktreePath)));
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
   * worktree can come back; its branch goes too when nothing is only there. Refuses while the agent is working or when there are changes.
   */
  removeWorktree(
    id: string,
    reason: "cleanup" | "unchanged",
  ): Promise<{ thread: Thread; events: ThreadEvent[] }> {
    return this.serial(id, async () => {
      await this.assertHere(id);
      const t = this.get(id);
      if (hasTurnInProgress(t)) throw new ThreadError(`${t.name} is working, so its copy stays.`);
      if (!t.worktreePath) return { thread: t, events: [] };
      if (await this.hasFolder(t)) {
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
      if (t.branch) {
        const tip = await this.git.revParse(this.repoRoot, t.branch).catch(() => null);
        const ahead = await this.git.commitsAhead(this.repoRoot, t.baseBranch, t.branch).catch(() => 1);
        // Only when the branch has nothing of its own, or nothing beyond what was merged.
        if (tip && (t.merged ? tip === t.merged.tip : ahead === 0)) {
          branchDeleted = await this.git
            .deleteBranch(this.repoRoot, t.branch, true)
            .then(() => true)
            .catch(() => false);
        }
      }
      return this.commitAll(id, [
        { type: "worktree-removed", payload: { branchDeleted, discarded: false, reason } },
        ...(await leftover(t.worktreePath)),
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
    if (!check) throw new ThreadError("The task's state could not be rebuilt.");
    for (const e of written) await this.store.appendEvent(e);
    // Read the events back: they come in the log's order, with anything another window
    // appended in between, so every window ends up with the same thread.
    const after = await this.catchUp(id);
    const thread = this.threads.get(id);
    if (!thread) throw new ThreadError("The task's state could not be rebuilt.");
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

/** Several messages as one, without those that are not there. */
export const joined = (...texts: (string | null | undefined)[]): string => texts.filter(Boolean).join("\n\n");

const kept = (reason: string): NewEvent => ({ type: "worktree-kept", payload: { reason } });

/** Names what is still on disk of a copy that git has let go of. It is not deleted here: it may not be only ours any more. */
async function leftover(dir: string | null): Promise<NewEvent[]> {
  return dir !== null && (await exists(dir)) ? [kept(`Some files could not be deleted, as another program may have them open. You can delete this folder: ${dir}`)] : [];
}

/** git's own explanation of a failure, which is what the user needs to see. */
function gitMessage(err: unknown): string {
  if (err instanceof GitError) return err.stderr.trim();
  return messageOf(err);
}
