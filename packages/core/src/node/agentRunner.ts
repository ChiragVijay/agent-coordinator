import { agentLabel } from "../agents";
import { layered, type ModelChoice, NO_CHOICE } from "../models";
import { isWorking, setupWaits, waitsFor } from "../queue";
import { hasTurnInProgress } from "../reduce";
import type { AgentEvent, AgentId, ApprovalDecision, Editor, Thread, ThreadEvent } from "../schema";
import type { AgentAdapter, AgentSession } from "./agent";
import { KeyedQueue } from "./fsutil";
import { TurnLeases } from "./lease";
import { CLOSING, type NewEvent, ThreadError, type ThreadService } from "./threadService";

export interface RunnerHooks {
  /** New events were stored for a thread. */
  changed(threadId: string, events: ThreadEvent[]): void;
  delta(threadId: string, itemId: string, text: string): void;
  activity(threadId: string, text: string | null): void;
  /** The thread's turn is over, or its agent never got to it. Not called when the user stopped it, or when it goes on with a message that waited. */
  finished?(threadId: string, status: "completed" | "failed"): void;
  /** The thread can take a message again, and its slot is free. */
  freed?(threadId: string): void;
  /** Something went wrong outside a turn (storing an event failed). */
  failed(threadId: string, err: unknown): void;
  /** The thread's copy is about to be set up. What that prints goes to the function this returns, and nowhere else. */
  setupStarts?(threadId: string): (text: string) => void;
  /** The model for threads that have none of their own. */
  defaultModel?(): ModelChoice;
}

interface Live {
  session: AgentSession | null;
  starting: Promise<AgentSession> | null;
  /** A turn is under way, as last reported by the agent. */
  turn: boolean;
}

/**
 * What a message means for a copy that is not set up yet. `auto`: set it up first, unless that waits for the
 * user. `confirmed` and `skip` are the user's word to run it, or to go on without. `later`: it stays due.
 */
type SetupChoice = "auto" | "confirmed" | "skip" | "later";

/** The user (or the project closing) stopped the thread before its agent was up. */
class StoppedStarting extends ThreadError {}

/**
 * Connects threads to agent sessions: one session per thread, started on the first message
 * and kept for the turns after it. Everything a session reports is stored through the thread
 * service, in order, so the log stays the source of truth.
 */
export class AgentRunner {
  private readonly live = new Map<string, Live>();
  /** Threads with a message on its way or a turn under way, from send until the turn ends. */
  private readonly busy = new Set<string>();

  /** The setups under way: what stops each, and when it is over. */
  private readonly settingUp = new Map<string, { stop: AbortController; over: Promise<unknown> }>();
  private disposed = false;

  constructor(
    private readonly threads: ThreadService,
    private readonly adapterFor: (agent: AgentId) => AgentAdapter | null,
    private readonly hooks: RunnerHooks,
  ) {}

  /** Sends the user's message, after one that waited, and starts a turn. Resolves once the agent has accepted it. */
  async send(threadId: string, text: string, setup: "auto" | "later" = "auto"): Promise<void> {
    if (this.busy.has(threadId)) throw new ThreadError("The agent is still working on the last message.");
    await this.deliver(threadId, text, setup);
  }

  /**
   * Starts the thread's queued message now. Does nothing when it has none, or another window was
   * first. False when it goes on waiting, because another window's task has the user's folder.
   * One whose setup waits for the user goes on waiting, unless `setup` has their answer.
   */
  async start(threadId: string, setup: "auto" | "confirmed" | "skip" = "auto"): Promise<boolean> {
    return this.busy.has(threadId) || (await this.deliver(threadId, null, setup));
  }

  /** Starts what is queued and need not wait any longer, oldest first, for as long as fewer than `limit` threads work. */
  startQueued(limit: number): void {
    if (this.disposed) return;
    const waiting = this.threads.list().filter((t) => t.queued && !t.merged && t.status === "idle" && !setupWaits(t)).reverse();
    for (const t of waiting) {
      const all = this.threads.list();
      if (this.busy.has(t.id) || waitsFor(t, all) || this.editing(t)) continue;
      const working = all.filter((x) => isWorking(x) || (x.status === "idle" && this.busy.has(x.id))).length;
      // What the user started themselves waits only for their folder.
      if (t.queued?.by === "coordinator" && working >= limit) continue;
      void this.start(t.id).catch((err: unknown) => this.hooks.failed(t.id, err));
    }
  }

  /** Another thread at work in the user's folder. Two at once would undo each other's edits. */
  private editing(t: Thread): Thread | undefined {
    if (t.place !== "folder") return undefined;
    return this.threads.list().find((x) => x.id !== t.id && x.place === "folder" && (hasTurnInProgress(x) || this.busy.has(x.id)));
  }

  // A thread lease alone cannot exclude a different task in another window.
  private folderOwner: string | null = null;
  private readonly folderLock = new KeyedQueue();

  private claimFolder(id: string): Promise<boolean> {
    if (this.threads.get(id).place !== "folder") return Promise.resolve(true);
    return this.folderLock.run(TurnLeases.folder, async () => {
      if (this.folderOwner) return this.folderOwner === id;
      if (await this.threads.leases.acquire(TurnLeases.folder)) return false;
      this.folderOwner = id;
      return true;
    });
  }

  /** False when a queued message has to wait for the user's folder. */
  private async deliver(threadId: string, text: string | null, setup: SetupChoice): Promise<boolean> {
    const editing = this.editing(this.threads.get(threadId));
    if (editing) throw new ThreadError(`${editing.name} is working in your folder. Wait for it to finish, or stop it.`);
    // The turn's own events reach the log a moment after the agent accepts the message, so the
    // thread's status alone cannot tell that a turn is under way.
    this.busy.add(threadId);
    let started = false;
    let blocked = false;
    try {
      // One window runs a thread's turn at a time; the lease tells the others.
      if (await this.threads.leases.acquire(threadId)) {
        blocked = true;
        if (text === null) return true;
        throw new ThreadError(ELSEWHERE);
      }
      if (!(await this.claimFolder(threadId))) {
        blocked = true;
        if (text === null) return false;
        throw new ThreadError("Another task is working in your folder. Wait for it to finish.");
      }
      // Another window may have run a turn since this one last looked; this window's agent
      // process has not seen it, so start afresh from the agent's own record.
      if ((await this.threads.sync(threadId)).length) await this.close(threadId);
      const { queued } = this.threads.get(threadId);
      if (text === null && !queued) return true;
      if (text !== null && setupWaits(this.threads.get(threadId))) throw new ThreadError("Its copy is not set up yet. Choose how to go on first.");
      // The queue looked before the sync: another window may have found since that the user has to answer.
      if (setup === "auto" && setupWaits(this.threads.get(threadId))) return true;
      const message = [queued?.text, text].filter(Boolean).join("\n\n");
      started = await this.sendNow(threadId, message, queued?.by ?? "user", text === null, setup);
      return true;
    } finally {
      if (!started) {
        // It may have been shown as starting.
        this.hooks.activity(threadId, null);
        // The other window's events wake the queue when its turn finishes.
        await this.free(threadId, !blocked);
      }
    }
  }

  /**
   * The turn is over (or never started): let any window run the next one. Not when the agent
   * has already gone on to another turn by itself, as Codex does while working toward a goal.
   */
  private async free(threadId: string, notify = true): Promise<void> {
    if (this.live.get(threadId)?.turn) return;
    if (this.folderOwner === threadId) {
      await this.folderLock.run(TurnLeases.folder, async () => {
        if (this.folderOwner !== threadId) return;
        await this.threads.leases.release(TurnLeases.folder);
        this.folderOwner = null;
      });
    }
    await this.threads.leases.release(threadId).catch(() => undefined);
    // It went on by itself just now. It takes the leases again before that turn is stored, and is still busy.
    if (this.live.get(threadId)?.turn) return;
    this.busy.delete(threadId);
    if (notify) this.hooks.freed?.(threadId);
  }

  /**
   * Closes the thread's agent process when it is idle, without touching the thread. Used when
   * another window ran a turn on the thread, so the next turn here starts from the agent's
   * own record of that turn rather than from this process's older copy.
   */
  async forget(threadId: string): Promise<void> {
    if (!this.busy.has(threadId)) await this.close(threadId);
  }

  private async close(threadId: string): Promise<void> {
    const live = this.live.get(threadId);
    if (!live) return;
    this.live.delete(threadId);
    const session = live.session ?? (await live.starting?.catch(() => null));
    await session?.dispose().catch(() => undefined);
  }

  /** True once the agent has accepted the message and a turn is under way. */
  private async sendNow(threadId: string, text: string, by: Editor, wasQueued: boolean, setup: SetupChoice): Promise<boolean> {
    const t = this.threads.get(threadId);
    if (t.merged) throw new ThreadError("This task was merged. Start a new task to keep going.");
    if (t.status === "archived") throw new ThreadError("Restore the task before sending it a message.");
    if (t.status !== "idle") throw new ThreadError("The agent is still working on the last message.");
    let ready: Awaited<ReturnType<ThreadService["prepare"]>>;
    try {
      ready = await this.threads.prepare(threadId);
    } catch (err) {
      // The user still has what they typed. A message that waited has no other place to say why it stopped.
      if (!wasQueued) throw err;
      await this.store(threadId, [
        { type: "user-message", payload: { text, by } },
        { type: "error", payload: { message: messageOf(err), detail: null } },
      ]);
      this.hooks.finished?.(threadId, "failed");
      return false;
    }
    if (ready.events.length) this.hooks.changed(threadId, ready.events);
    // The project closed meanwhile. A message that waited goes on waiting.
    if (this.disposed) {
      if (wasQueued) return false;
      throw new ThreadError("The project was closed before your message was sent.");
    }
    if (ready.thread.setup && setup !== "later") {
      // The message waits in the log meanwhile, so it is not lost when VS Code closes or the setup fails.
      if (!wasQueued) await this.store(threadId, [{ type: "queued", payload: { text, by, after: null } }]);
      if (!(await this.setUp(threadId, setup))) return false;
      // The coordinator may have added to it since.
      ({ text, by } = this.threads.get(threadId).queued ?? { text, by });
    }
    await this.store(threadId, [{ type: "user-message", payload: { text, by } }]);

    let session: AgentSession;
    // Starting takes a moment, and the thread is not running yet: say what is going on.
    if (!this.live.get(threadId)?.session) this.hooks.activity(threadId, `Starting ${agentLabel(t.agent)}`);
    try {
      session = await this.session(this.threads.get(threadId), ready.cwd);
    } catch (err) {
      const stopped = err instanceof StoppedStarting;
      await this.store(threadId, [
        stopped
          ? { type: "turn-complete", payload: { turnId: null, status: "interrupted", error: null } }
          : { type: "error", payload: { message: messageOf(err), detail: null } },
      ]);
      if (!stopped) this.hooks.finished?.(threadId, "failed");
      return false;
    } finally {
      this.hooks.activity(threadId, null);
    }
    try {
      await session.send(text);
      return true;
    } catch (err) {
      await this.store(threadId, [
        { type: "turn-complete", payload: { turnId: null, status: "failed", error: messageOf(err) } },
      ]);
      return false;
    }
  }

  /** Sets up the thread's new copy. False when it did not go through: then the thread waits for the user. */
  private async setUp(threadId: string, how: "auto" | "confirmed" | "skip"): Promise<boolean> {
    if (this.disposed) return false;
    const stop = new AbortController();
    // Skipping runs nothing, and what the failed setup printed can still be read.
    if (how !== "skip") this.hooks.activity(threadId, "Setting up");
    const output = (how !== "skip" && this.hooks.setupStarts?.(threadId)) || (() => undefined);
    const run = async () => {
      // It waited for the user, and does not any more: every window should see that.
      if (how === "confirmed") await this.store(threadId, [{ type: "setup", payload: { result: "due", note: null } }]);
      const did = await this.threads.setUp(threadId, { how, signal: stop.signal, output });
      if (did.thread.setup || !stop.signal.aborted || stop.signal.reason === CLOSING) return did;
      // The user stopped it just as it ended. The message still must not go.
      const late = await this.threads.record(threadId, [{ type: "setup", payload: { result: "failed", note: "Setup was stopped." } }]);
      return { thread: late.thread, events: [...did.events, ...late.events] };
    };
    const over = run();
    this.settingUp.set(threadId, { stop, over });
    try {
      const { thread, events } = await over;
      if (events.length) this.hooks.changed(threadId, events);
      return thread.setup === null && !this.disposed;
    } finally {
      this.settingUp.delete(threadId);
    }
  }

  private async endSetup(threadId: string, reason?: typeof CLOSING): Promise<void> {
    const setup = this.settingUp.get(threadId);
    setup?.stop.abort(reason);
    await setup?.over.catch(() => undefined);
  }

  /** True while a message is on its way to the agent or its turn is under way. */
  isBusy(threadId: string): boolean {
    return this.busy.has(threadId);
  }

  /** Refuses an action on a working thread, before anything is stopped, so it never cuts a turn short. */
  assertIdle(threadId: string, action: string): void {
    const t = this.threads.get(threadId);
    if (hasTurnInProgress(t) || this.isBusy(threadId)) {
      throw new ThreadError(`${t.name} is working. Stop its turn before ${action}.`);
    }
  }

  /** True while any thread has an agent process, or a message on its way to one. */
  hasSessions(): boolean {
    return this.live.size > 0 || this.busy.size > 0;
  }

  /** Passes the user's answer to the waiting agent and records it. */
  async respond(threadId: string, requestId: string, decision: ApprovalDecision): Promise<void> {
    const session = this.live.get(threadId)?.session;
    if (!session && (await this.threads.leases.elsewhere(threadId))) throw new ThreadError(ELSEWHERE_ANSWER);
    if (!session || !session.respond(requestId, decision)) {
      throw new ThreadError("The agent is no longer waiting for that answer.");
    }
    await this.store(threadId, [{ type: "approval-decision", payload: { requestId, decision } }]);
  }

  async interrupt(threadId: string): Promise<void> {
    if (this.settingUp.has(threadId)) return this.endSetup(threadId);
    const live = this.live.get(threadId);
    // Its send is waiting for the agent to start, and settles the thread once it hears of this.
    if (live && !live.session) return this.close(threadId);
    if (!live) {
      if (await this.threads.leases.elsewhere(threadId)) throw new ThreadError(ELSEWHERE_STOP);
      // Nothing is running, but the thread thinks so (the agent process died quietly): settle it.
      await this.free(threadId);
      const t = this.threads.get(threadId);
      if (hasTurnInProgress(t)) {
        await this.store(threadId, [
          { type: "turn-complete", payload: { turnId: null, status: "interrupted", error: null } },
        ]);
      }
      return;
    }
    await live.session?.interrupt();
  }

  /** Starts a fresh agent process for the thread, carrying on the agent's own session. */
  async restart(threadId: string): Promise<void> {
    if (await this.threads.leases.elsewhere(threadId)) throw new ThreadError(ELSEWHERE_STOP);
    await this.stop(threadId, null);
    const ready = await this.threads.prepare(threadId);
    if (ready.events.length) this.hooks.changed(threadId, ready.events);
    // A new copy is set up with the next message, and the agent starts after that.
    if (ready.thread.setup) return;
    try {
      const { sessionId } = await this.session(ready.thread, ready.cwd);
      // It says that the agent is back, which the log only gets by itself when the session is another one.
      if (sessionId === ready.thread.agentSessionId) await this.store(threadId, [{ type: "session-started", payload: { sessionId, resumed: true } }]);
    } catch (err) {
      await this.store(threadId, [{ type: "error", payload: { message: messageOf(err), detail: null } }]);
    }
  }

  /**
   * Ends the thread's agent process. A turn it was in the middle of is recorded as interrupted,
   * with `reason` as the note, so the thread never shows as working with no agent behind it.
   */
  async stop(threadId: string, reason: string | null = null): Promise<void> {
    const ours = this.busy.has(threadId) || this.threads.leases.holds(threadId);
    await this.endSetup(threadId);
    if (this.live.has(threadId)) {
      await this.close(threadId);
      this.hooks.activity(threadId, null);
    }
    const t = this.threads.has(threadId) ? this.threads.get(threadId) : null;
    // A turn another window is running is that window's to end.
    const elsewhere = !ours && (await this.threads.leases.elsewhere(threadId).catch(() => null));
    if (t && !elsewhere && hasTurnInProgress(t)) {
      await this.store(threadId, [{ type: "turn-complete", payload: { turnId: null, status: "interrupted", error: reason } }]);
    }
    await this.free(threadId);
  }

  async dispose(reason: string | null = null): Promise<void> {
    this.disposed = true;
    const setups = [...this.settingUp.keys()];
    await Promise.all(setups.map((id) => this.endSetup(id, CLOSING)));
    await Promise.all([...this.live.keys(), ...setups].map((id) => this.stop(id, reason)));
    while (this.writing.size) await Promise.all(this.writing);
  }

  private session(thread: Thread, cwd: string): Promise<AgentSession> {
    const live = this.live.get(thread.id);
    if (live?.session) return Promise.resolve(live.session);
    if (live?.starting) return live.starting;
    const adapter = this.adapterFor(thread.agent);
    if (!adapter) return Promise.reject(new ThreadError(`${thread.agent} cannot run tasks yet.`));

    const id = thread.id;
    const entry: Live = { session: null, starting: null, turn: false };
    const current = () => this.live.get(id) === entry;
    entry.starting = adapter
      .start({
        cwd,
        readOnly: thread.place === "read-only",
        shared: thread.place === "folder",
        resumeSessionId: thread.agentSessionId,
        instructions: null,
        model: () => layered(this.hooks.defaultModel?.() ?? NO_CHOICE, this.threads.get(id).model),
        listener: {
          event: (e: AgentEvent) => {
            if (!current()) return;
            if (e.type === "turn-started") {
              entry.turn = true;
              this.busy.add(id);
            } else if (e.type === "turn-complete") entry.turn = false;
            void this.store(id, [e as NewEvent]);
          },
          delta: (itemId, text) => {
            if (current()) this.hooks.delta(id, itemId, text);
          },
          activity: (text) => {
            if (current()) this.hooks.activity(id, text);
          },
          closed: () => {
            if (!current()) return;
            this.live.delete(id);
            void this.free(id);
            this.hooks.activity(id, null);
          },
        },
      })
      .then(async (session) => {
        entry.session = session;
        entry.starting = null;
        if (!current()) {
          await session.dispose();
          throw new StoppedStarting("The task was stopped while its agent was starting.");
        }
        if (session.sessionId !== thread.agentSessionId) {
          await this.store(id, [{ type: "session-started", payload: { sessionId: session.sessionId, resumed: session.resumed } }]);
        }
        return session;
      })
      .catch((err: unknown) => {
        if (current()) this.live.delete(id);
        throw err;
      });
    this.live.set(id, entry);
    return entry.starting;
  }

  /** Writes still under way; dispose waits for them so none lands after the project closes. */
  private readonly writing = new Set<Promise<void>>();
  private readonly order = new KeyedQueue();

  /** Stores events in order; reports a failure to store instead of throwing from a callback. */
  private store(threadId: string, events: NewEvent[]): Promise<void> {
    const write = this.order.run(threadId, () => this.storeNow(threadId, events)).finally(() => this.writing.delete(write));
    this.writing.add(write);
    return write;
  }

  private async storeNow(threadId: string, events: NewEvent[]): Promise<void> {
    try {
      // Held already for a turn this window sent; a turn the agent started by itself takes it here.
      if (
        events.some((e) => e.type === "turn-started") &&
        ((await this.threads.leases.acquire(threadId)) || !(await this.claimFolder(threadId)))
      ) {
        // Another window took the thread between two such turns: that one goes on, this one ends.
        await this.close(threadId);
        return this.free(threadId, false);
      }
      const done = await this.threads.record(threadId, events);
      // Free the thread before anyone hears the turn is over, so a reply to that news goes through.
      if (events.some((e) => e.type === "turn-complete")) await this.free(threadId);
      this.hooks.changed(threadId, done.events);
      const end = events.find((e) => e.type === "turn-complete");
      if (end && end.payload.status !== "interrupted" && !done.thread.queued) this.hooks.finished?.(threadId, end.payload.status);
    } catch (err) {
      this.hooks.failed(threadId, err);
    }
  }
}

const ELSEWHERE = "This task is working in another VS Code window. Send your message there, or wait for it to finish.";
const ELSEWHERE_ANSWER = "This task is working in another VS Code window. Answer it there.";
const ELSEWHERE_STOP = "This task is working in another VS Code window. Stop it there.";

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
