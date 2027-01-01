import { agentLabel } from "../agents";
import { joined, messageOf } from "../ids";
import { hasReset, modelBack, resumesAt } from "../limits";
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
  /** The thread's turn is over, or its agent never got to it. Not called when the user or the plan's limit stopped it, or when it goes on with a message that waited. */
  finished?(threadId: string, status: "completed" | "failed"): void;
  /** The thread can take a message again, and its slot is free. */
  freed?(threadId: string): void;
  /** Something went wrong outside a turn (storing an event failed). */
  failed(threadId: string, err: unknown): void;
  /** The thread's copy is about to be set up. What that prints goes to the function this returns, and nowhere else. */
  setupStarts?(threadId: string): (text: string) => void;
  /** The model for threads that have none of their own. */
  defaultModel?(): ModelChoice;
  /** The setting: what the plan's limit stopped goes on by itself. */
  autoResume?(): boolean;
  /** Something else is being done with the thread, such as merging it, so it does not go on by itself now. */
  taken?(threadId: string): boolean;
}

/** What an agent is told when it goes on with a turn that the plan's limit had stopped. */
export const GO_ON = "The usage limit that stopped you has reset. Go on where you left off.";

interface Live {
  session: AgentSession | null;
  starting: Promise<AgentSession> | null;
  /** A turn is under way, as last reported by the agent. */
  turn: boolean;
  /** When the last turn began that this agent process knows of. */
  knows: string | undefined;
}

/**
 * What a message means for a copy that is not set up yet. `auto`: set it up first, unless that waits for the
 * user. `confirmed` and `skip` are the user's word to run it, or to go on without. `later`: it stays due.
 */
type SetupChoice = "auto" | "confirmed" | "skip" | "later";

/** What keeps a thread busy: a message, until its turn is over, or taking one back. */
interface Holder {
  /** Only the holder itself lets go of the thread until this is set. From then on the end of its turn, or of the agent, does too. */
  handed: boolean;
}

/** A message being brought to a thread's agent, from the first look at whether it can go. */
interface Delivery extends Holder {
  /** It has the user's answer about the setup, and has yet to act on it or is doing that. */
  answered: boolean;
  /** The user pressed Stop before it got to the agent, and has not started it again since. */
  stopped: boolean;
  /** The agent has accepted it. */
  started: boolean;
  /** Settles once the thread is free again, or its turn is under way. Never fails. */
  over: Promise<void>;
}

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

  /**
   * What each busy thread is busy with, unless its agent began a turn by itself. What ends for an
   * older one must not let go of the thread, or its next message would be sent twice.
   */
  private readonly holders = new Map<string, Holder>();
  /** What is on its way to each thread's agent. */
  private readonly delivering = new Map<string, Delivery>();
  /** Threads that are being let go of, and when that is over. */
  private readonly freeing = new Map<string, Promise<void>>();
  /** The setups under way: what stops each, and when it is over. */
  private readonly settingUp = new Map<string, { stop: AbortController; over: Promise<unknown> }>();
  private disposed = false;

  /** The plan has run out: when that was last said, and until when, if that is known. */
  private noPlan: { at: string; until: string | null } | null = null;
  /** When the last turn of each thread, and of the coordinator, began. */
  private readonly began = new Map<string, string>();
  /** When the latest of the turns began that got something done, so there was more of the plan then. */
  private provenAt = "";

  constructor(
    private readonly threads: ThreadService,
    private readonly adapterFor: (agent: AgentId) => AgentAdapter | null,
    private readonly hooks: RunnerHooks,
  ) {
    for (const t of threads.list()) {
      if (t.turnAt) this.began.set(t.id, t.turnAt);
      this.proves(t.workedAt);
    }
    for (const { status, merged, limited } of threads.list()) {
      // Without a time, the next turn shows whether there is more by now.
      if (limited?.why === "plan" && limited.until && status !== "archived" && !merged) this.planRanOut(limited.until, limited.at);
    }
  }

  /** The agent said at `at` that the plan has run out. Nothing in the queue starts until there is more. */
  planRanOut(until: string | null, at: string): void {
    if (at <= this.provenAt) return;
    const known = this.hold();
    // The last of the limits counts, and one refusal can leave out what another had said.
    const last = [known?.until, until].filter((u) => u != null).sort().at(-1) ?? null;
    this.noPlan = { at: this.noPlan && this.noPlan.at > at ? this.noPlan.at : at, until: last };
  }

  /**
   * A turn of `who` (a thread, or the coordinator) began at `at`, or got something done. One that
   * began after the plan ran out and gets something done shows that there is more.
   */
  noteTurn(who: string, did: "began" | "worked", at: string): void {
    if (did === "began") this.began.set(who, at);
    else this.proves(this.began.get(who));
  }

  private proves(began: string | undefined): void {
    if (!began || began <= this.provenAt) return;
    this.provenAt = began;
    if (this.noPlan && began > this.noPlan.at) this.noPlan = null;
  }

  /** What the queue waits for, when the plan has run out. */
  hold(): { until: string | null } | null {
    if (this.noPlan?.until && hasReset(this.noPlan.until)) this.noPlan = null;
    return this.noPlan && { until: this.noPlan.until };
  }

  /** Follows from what happened on a thread, here or in another window, whether the plan has run out. */
  observe(threadId: string, events: readonly ThreadEvent[]): void {
    for (const e of events) {
      if (e.type === "turn-started") this.noteTurn(threadId, "began", e.ts);
      else if (WORKED.has(e.type)) this.noteTurn(threadId, "worked", e.ts);
    }
    const { limited } = this.threads.get(threadId);
    if (limited?.why === "plan" && events.some((e) => e.type === "turn-complete" && e.ts === limited.at)) this.planRanOut(limited.until, limited.at);
  }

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
    return this.deliverNext(threadId, setup, null);
  }

  /**
   * Goes on now with a thread that the plan's limit stopped, because the user asked. Does nothing when
   * it is not stopped any more. False when it has to wait for the user's folder.
   */
  async resume(threadId: string): Promise<boolean> {
    return this.deliverNext(threadId, "auto", "user");
  }

  /**
   * For what the user clicked. The queue may be trying the same thread just then, and can find that it
   * has to wait, or a turn may just have ended. Then this looks for itself, so that the user hears why
   * it has to wait, and their answer about the setup counts.
   */
  private async deliverNext(threadId: string, setup: "auto" | "confirmed" | "skip", resume: "user" | null): Promise<boolean> {
    // The user wants what they had stopped after all, and it is still on its way.
    const stopped = this.delivering.get(threadId);
    if (stopped) stopped.stopped = false;
    while (this.busy.has(threadId)) {
      const other = this.delivering.get(threadId);
      const over = other?.over ?? this.freeing.get(threadId);
      // A turn is under way, or the message is being taken back.
      if (!over) return true;
      const used = other?.answered || !setupWaits(this.threads.get(threadId));
      await over;
      if (other?.started || other?.stopped || this.disposed) {
        // The click may have shown it as starting after the other one had cleared that.
        if (!this.busy.has(threadId)) this.hooks.activity(threadId, null);
        return true;
      }
      // An answer is only to what the user was asked at the click, and only the first one counts. So a second
      // click does not run a setup again that has just failed, and none goes against a Stop meanwhile.
      if (used) setup = "auto";
    }
    return this.deliver(threadId, null, setup, resume);
  }

  /**
   * Takes back the message that waits for the thread, and returns its text. Null when it does not
   * wait any more: it is on its way to the agent, or was taken back in another window.
   */
  async takeBack(threadId: string): Promise<{ text: string | null; events: ThreadEvent[] }> {
    if (this.busy.has(threadId)) {
      // During a turn this window has the lease, and nothing is sent before the turn is over. Unless the
      // agent began that turn by itself while the message was on its way.
      const onItsWay = this.holders.get(threadId)?.handed === false;
      return !onItsWay && hasTurnInProgress(this.threads.get(threadId)) ? this.threads.takeBack(threadId, true) : { text: null, events: [] };
    }
    // Held like a turn, so that neither this window nor another one sends the message meanwhile.
    const holder: Holder = { handed: false };
    this.busy.add(threadId);
    this.holders.set(threadId, holder);
    try {
      if (await this.threads.leases.acquire(threadId)) throw new ThreadError(ELSEWHERE_TAKE_BACK);
      // Another window may have run a turn that this one's agent process has not seen.
      const missed = await this.threads.sync(threadId);
      if (missed.length) await this.close(threadId);
      this.observe(threadId, missed);
      // The project closed meanwhile, and nobody is left to give the text to. The message goes on waiting.
      if (this.disposed) return { text: null, events: missed };
      const { text, events } = await this.threads.takeBack(threadId, false);
      return { text, events: [...missed, ...events] };
    } finally {
      holder.handed = true;
      await this.free(threadId);
      // "Start now" may have been pressed meanwhile, and shows it as starting.
      if (!this.busy.has(threadId)) this.hooks.activity(threadId, null);
    }
  }

  /** The plan has reset since the limit stopped the thread, and it goes on by itself. */
  private due(t: Thread): boolean {
    const at = resumesAt(t, this.hooks.autoResume?.() ?? false);
    return at !== null && hasReset(at) && !this.hooks.taken?.(t.id);
  }

  /**
   * Goes on with what the plan's limit stopped, once that has reset, then starts what is queued and
   * need not wait any longer. Oldest first, for as long as fewer than `limit` threads work.
   */
  startQueued(limit: number): void {
    if (this.disposed) return;
    const full = () => this.threads.list().filter((x) => isWorking(x) || (x.status === "idle" && this.busy.has(x.id))).length >= limit;
    const paused = this.threads.list().filter((t) => this.due(t)).sort((a, b) => a.limited!.at.localeCompare(b.limited!.at));
    for (const t of paused) {
      if (this.busy.has(t.id) || this.editing(t) || full()) continue;
      void this.deliver(t.id, null, "auto", "app").catch((err: unknown) => this.hooks.failed(t.id, err));
    }
    // Each would start only to fail.
    if (this.hold()) return;
    const waiting = this.threads.list().filter((t) => t.queued && !t.merged && t.status === "idle" && !setupWaits(t)).reverse();
    for (const t of waiting) {
      if (modelBack(t, this.threads.list(), this.hooks.defaultModel?.() ?? NO_CHOICE)) continue;
      if (this.busy.has(t.id) || waitsFor(t, this.threads.list()) || this.editing(t)) continue;
      // What the user started themselves waits only for their folder.
      if (t.queued?.by === "coordinator" && full()) continue;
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

  /**
   * Sends a message, the one that waited, or (`resume`) word to go on after a limit. False when
   * what waited has to wait longer, for the user's folder.
   */
  private deliver(threadId: string, text: string | null, setup: SetupChoice, resume: "app" | "user" | null = null): Promise<boolean> {
    const delivery: Delivery = { answered: setup === "confirmed" || setup === "skip", stopped: false, handed: false, started: false, over: Promise.resolve() };
    const done = this.attempt(threadId, text, setup, resume, delivery);
    const over = () => {
      if (this.delivering.get(threadId) === delivery) this.delivering.delete(threadId);
    };
    delivery.over = done.then(over, over);
    this.delivering.set(threadId, delivery);
    return done;
  }

  private async attempt(threadId: string, text: string | null, setup: SetupChoice, resume: "app" | "user" | null, delivery: Delivery): Promise<boolean> {
    const editing = this.editing(this.threads.get(threadId));
    if (editing) throw new ThreadError(`${editing.name} is working in your folder. Wait for it to finish, or stop it.`);
    // The turn's own events reach the log a moment after the agent accepts the message, so the
    // thread's status alone cannot tell that a turn is under way.
    this.busy.add(threadId);
    this.holders.set(threadId, delivery);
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
      // It may also have read of that turn before, with something else it did to the thread.
      const missed = await this.threads.sync(threadId);
      const t = this.threads.get(threadId);
      const live = this.live.get(threadId);
      if (missed.length || (live && live.knows !== t.turnAt)) await this.close(threadId);
      const { queued } = t;
      // Another window was first, or the user has decided otherwise there.
      if (resume && (resume === "app" ? !this.due(t) : !t.limited)) return true;
      if (text === null && !queued && !resume) return true;
      if (text !== null && setupWaits(this.threads.get(threadId))) throw new ThreadError("Its copy is not set up yet. Choose how to go on first.");
      // The queue looked before the sync: another window may have found since that the user has to answer.
      if (setup === "auto" && setupWaits(this.threads.get(threadId))) return true;
      // A message that waited says what comes next, and the agent knows what it was in the middle of.
      const goesOn = resume && !queued ? resume : null;
      delivery.started = await this.sendNow(threadId, delivery, text, queued?.by ?? (goesOn ? t.askedBy : "user"), setup, goesOn);
      return true;
    } finally {
      // What the user clicks from here on answers what came of it.
      delivery.answered = false;
      // Once it was handed on, the thread can have been let go of already, and be busy with the next message.
      if (!delivery.started && this.holders.get(threadId) === delivery) {
        delivery.handed = true;
        // It may have been shown as starting.
        this.hooks.activity(threadId, null);
        // The other window's events wake the queue when its turn finishes.
        await this.free(threadId, !blocked);
      }
    }
  }

  /**
   * The turn is over (or never started): let any window run the next one. Not when the agent
   * has already gone on to another turn by itself, as Codex does while working toward a goal, or
   * when the next message is on its way to it.
   */
  private free(threadId: string, notify = true): Promise<void> {
    const holder = this.holders.get(threadId);
    if (holder && !holder.handed) return Promise.resolve();
    // One at a time, so that none lets go of a lease that was taken after another one was done.
    const before = this.freeing.get(threadId);
    const done = before ? before.then(() => this.letGo(threadId, holder, notify)) : this.letGo(threadId, holder, notify);
    const over = () => {
      if (this.freeing.get(threadId) === freed) this.freeing.delete(threadId);
    };
    const freed = done.then(over, over);
    this.freeing.set(threadId, freed);
    return done;
  }

  private async letGo(threadId: string, holder: Holder | undefined, notify: boolean): Promise<void> {
    if (this.live.get(threadId)?.turn || this.holders.get(threadId) !== holder) return;
    // Nothing else starts on it until this is over.
    this.busy.add(threadId);
    if (this.folderOwner === threadId) {
      await this.folderLock.run(TurnLeases.folder, async () => {
        if (this.folderOwner !== threadId) return;
        await this.threads.leases.release(TurnLeases.folder);
        this.folderOwner = null;
      });
      // It went on by itself meanwhile, and counts on the lease that it still has.
      if (this.live.get(threadId)?.turn) return;
    }
    await this.threads.leases.release(threadId).catch(() => undefined);
    // It went on by itself just now. It takes the leases again before that turn is stored, and is still busy.
    if (this.live.get(threadId)?.turn) return;
    this.holders.delete(threadId);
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

  /**
   * Sends what waits and what the user `typed`, or word to go on. True once the agent has accepted
   * it and a turn is under way.
   */
  private async sendNow(
    threadId: string,
    delivery: Delivery,
    typed: string | null,
    by: Editor,
    setup: SetupChoice,
    resume: "app" | "user" | null = null,
  ): Promise<boolean> {
    const t = this.threads.get(threadId);
    if (t.merged) throw new ThreadError("This task was merged. Start a new task to keep going.");
    if (t.status === "archived") throw new ThreadError("Restore the task before sending it a message.");
    if (t.status !== "idle") throw new ThreadError("The agent is still working on the last message.");
    const known = resume ? GO_ON : joined(t.queued?.text, typed);
    /**
     * Writes how the turn begins in the log, and returns what to tell the agent. The coordinator can
     * add to what waits until then, and what it adds later waits for the next turn.
     */
    const open = async (then: NewEvent[] = []): Promise<string> => {
      let text = known;
      // Going on is not something that anyone said.
      if (resume) await this.store(threadId, [{ type: "resumed", payload: { by: resume } }, ...then]);
      else
        await this.store(threadId, then, () => this.threads.say(threadId, { typed, known, by, tell: (all) => (text = all) }, then));
      return text;
    };
    // Making the copy takes a moment, and so does the agent, and the thread is not running yet: say what is going on.
    const starts = () => {
      if (!this.live.get(threadId)?.session) this.hooks.activity(threadId, `Starting ${agentLabel(t.agent)}`);
    };
    starts();
    let ready: Awaited<ReturnType<ThreadService["prepare"]>>;
    try {
      ready = await this.threads.prepare(threadId);
    } catch (err) {
      // The user still has what they typed. A message that waited has no other place to say why it stopped.
      if (typed !== null) throw err;
      await open(failedToStart(messageOf(err), resume !== null));
      if (!resume) this.hooks.finished?.(threadId, "failed");
      return false;
    }
    if (ready.events.length) this.hooks.changed(threadId, ready.events);
    // The project closed meanwhile. A message that waited goes on waiting.
    if (this.disposed) {
      if (typed === null) return false;
      throw new ThreadError("The project was closed before your message was sent.");
    }
    if (ready.thread.setup && setup !== "later") {
      // The message waits in the log meanwhile, so it is not lost when VS Code closes or the setup fails.
      // Whatever waits by now stays, and says what comes next when the thread was to go on.
      const { queued } = this.threads.get(threadId);
      const waits = resume ? (queued ? null : GO_ON) : typed;
      if (waits !== null) await this.store(threadId, [], () => this.threads.queue(threadId, { text: waits, by: queued?.by ?? by }));
      typed = null;
      if (!(await this.setUp(threadId, setup, delivery.stopped))) return false;
      resume = null;
    }
    const text = await open();

    let session: AgentSession;
    starts();
    try {
      delivery.handed = true;
      // Stopped, or the project closed, before there was an agent to stop.
      if (delivery.stopped || this.disposed) throw new StoppedStarting("The task was stopped before its agent was started.");
      session = await this.session(this.threads.get(threadId), ready.cwd);
    } catch (err) {
      const stopped = err instanceof StoppedStarting;
      // The window closes. The thread is still paused, and goes on when the project is open again.
      if (stopped && resume && this.disposed) return false;
      await this.store(
        threadId,
        stopped ? [{ type: "turn-complete", payload: { turnId: null, status: "interrupted", error: null } }] : failedToStart(messageOf(err), resume !== null),
      );
      // Its turn ended in the log, which has told of it.
      if (!stopped && !resume) this.hooks.finished?.(threadId, "failed");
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

  /** Sets up the thread's new copy. False when it did not go through, or was `stopped` before it began: then the thread waits for the user. */
  private async setUp(threadId: string, how: "auto" | "confirmed" | "skip", stopped: boolean): Promise<boolean> {
    if (this.disposed) return false;
    const stop = new AbortController();
    if (stopped) stop.abort();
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
    // There is no agent to stop yet: its send sees this before it goes to one.
    const delivery = this.delivering.get(threadId);
    if (delivery && !delivery.handed) {
      delivery.stopped = true;
      // Unless it went on by itself just then.
      if (!this.live.get(threadId)?.turn) return;
    }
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
    if (ready.thread.setup || this.disposed) return;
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
   * A message that has not been handed to an agent yet still goes, to the next one.
   */
  async stop(threadId: string, reason: string | null = null): Promise<void> {
    const ours = this.busy.has(threadId) || this.threads.leases.holds(threadId);
    const holder = this.holders.get(threadId);
    const ends = !holder || holder.handed ? holder : undefined;
    /** What the thread is busy with by now that is not this one's to end: it was still on its way, or came later. */
    const next = () => {
      const now = this.holders.get(threadId);
      return now === ends ? undefined : now;
    };
    const settingUp = this.settingUp.has(threadId);
    await this.endSetup(threadId);
    // Its message goes no further, and lets go of the thread itself.
    if (settingUp) await this.delivering.get(threadId)?.over;
    if (this.live.has(threadId)) {
      await this.close(threadId);
      this.hooks.activity(threadId, null);
    }
    // What the agent reported last can still be on its way to the log, such as that its turn began.
    await this.order.run(threadId, async () => undefined);
    const t = this.threads.has(threadId) ? this.threads.get(threadId) : null;
    // A turn another window is running is that window's to end.
    const elsewhere = !ours && (await this.threads.leases.elsewhere(threadId).catch(() => null));
    // While the next message has no agent yet, a turn under way is one that the closed agent began by itself.
    if (t && !elsewhere && !next()?.handed && hasTurnInProgress(t)) {
      await this.store(threadId, [{ type: "turn-complete", payload: { turnId: null, status: "interrupted", error: reason } }]);
    }
    if (!next()) await this.free(threadId);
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
    const entry: Live = { session: null, starting: null, turn: false, knows: thread.turnAt };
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

  /**
   * Stores events in order; reports a failure to store instead of throwing from a callback.
   * `record` is for events that depend on what the log says by then.
   */
  private store(threadId: string, events: NewEvent[], record = () => this.threads.record(threadId, events)): Promise<void> {
    const write = this.order.run(threadId, () => this.storeNow(threadId, events, record)).finally(() => this.writing.delete(write));
    this.writing.add(write);
    return write;
  }

  private async storeNow(threadId: string, events: NewEvent[], record: () => Promise<{ thread: Thread; events: ThreadEvent[] }>): Promise<void> {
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
      const done = await record();
      const live = this.live.get(threadId);
      // Not when another window ran a turn just before this one.
      if (live && events.some((e) => e.type === "turn-started") && done.events.filter((e) => e.type === "turn-started").length === 1) live.knows = done.thread.turnAt;
      // Before the thread is free, as that starts what is queued.
      this.observe(threadId, done.events);
      // Free the thread before anyone hears the turn is over, so a reply to that news goes through.
      if (events.some((e) => e.type === "turn-complete")) await this.free(threadId);
      this.hooks.changed(threadId, done.events);
      const end = events.find((e) => e.type === "turn-complete");
      if (end && end.payload.status !== "interrupted" && !done.thread.queued && !done.thread.limited) this.hooks.finished?.(threadId, end.payload.status);
    } catch (err) {
      this.hooks.failed(threadId, err);
    }
  }
}

/** What only an agent that gets answers does. */
const WORKED: ReadonlySet<ThreadEvent["type"]> = new Set(["agent-message", "tool-call", "file-change"]);

/** The error that kept the agent from starting. After a limit it also ends the pause, so the thread waits for the user and is not tried again. */
const failedToStart = (message: string, paused: boolean): NewEvent[] => [
  { type: "error", payload: { message, detail: null } },
  ...(paused ? [{ type: "turn-complete", payload: { turnId: null, status: "failed", error: message } } satisfies NewEvent] : []),
];

const ELSEWHERE = "This task is working in another VS Code window. Send your message there, or wait for it to finish.";
const ELSEWHERE_ANSWER = "This task is working in another VS Code window. Answer it there.";
const ELSEWHERE_TAKE_BACK = "This task is working in another VS Code window. Take the message back there.";
const ELSEWHERE_STOP = "This task is working in another VS Code window. Stop it there.";
