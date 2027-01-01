import { randomBytes } from "node:crypto";
import * as path from "node:path";
import { type ChatEvent, type ChatState, lastAsk, type MemoryChange, startsTurn, type Suggestion } from "../chat";
import type { DiffStats } from "../diff";
import { messageOf } from "../ids";
import { chatLimit, type ChatLimit, hasReset } from "../limits";
import { unseenAnswers } from "../needs";
import type { Settings } from "../protocol";
import type { AgentEvent, Editor, PlanLimit } from "../schema";
import type { AgentAdapter, AgentSession } from "./agent";
import { ChatLog, type NewChatEvent } from "./chatLog";
import { coordinatorInstructions, earlierChat, finishedTasks, projectContext, type ReadReply, readReply, ROLE_ID, type Situation } from "./coordinatorPrompt";
import { KeyedQueue } from "./fsutil";
import { TurnLeases } from "./lease";
import type { Workspace } from "./workspace";

export class ChatError extends Error {}

export interface ChatHooks {
  /** New events in the log, written here or by another window. */
  changed(events: readonly ChatEvent[]): void;
  /** The whole log: it is another one now, or a view asked for it. */
  replaced(events: readonly ChatEvent[]): void;
  delta(itemId: string, text: string): void;
  activity(text: string | null): void;
  /** The coordinator started or stopped working. */
  state(): void;
  /** Creates the thread of a suggestion, whose task is its first message, and returns its id. `by` is who took it. */
  startThread(s: Extract<Suggestion, { type: "start-thread" }>, by: Editor): Promise<string>;
  /** Hands a thread a message, which it gets once it can take it. */
  messageThread(threadId: string, text: string): Promise<void>;
  settings(): ChatSettings;
  /** What the thread has changed so far, when that is known. */
  changesOf(threadId: string): DiffStats | null;
  /** The plan has run out, as a thread found out, so there is no use in telling the coordinator anything now. */
  held?(): boolean;
  /** Something failed that nobody is waiting for. */
  failed(err: unknown): void;
  /** A line for the output channel. */
  log(line: string): void;
}

export type ChatSettings = Pick<Settings, "startTasks" | "autoMemory" | "autoResume">;

/** A thread that the coordinator had put to work, and how that ended. */
export type Finished = Extract<ChatEvent, { type: "threads-finished" }>["payload"]["threads"][number];

/** One turn of the coordinator, from the moment it is asked until its answer is in the log. */
interface Turn {
  /** The question is in the log, so the turn has to end there too. */
  logged: boolean;
  stopping: boolean;
  ended: boolean;
  /** Text that has streamed in of messages that are not finished yet. */
  streamed: Map<string, string>;
  /** Finished threads started it, not the user. */
  report: boolean;
  /** Why what it starts waits for the user, or null when it goes ahead. */
  asksFirst: Situation["asksFirst"];
  timer?: NodeJS.Timeout;
  over: Promise<void>;
  free: () => void;
}

/** What the coordinator is told when it goes on with a turn that the plan's limit had stopped. What the turn was about follows. */
const GO_ON =
  "The usage limit that stopped your last turn has reset. Go on with it from where you were: do not say again what you said, or ask for tasks and memory changes that you asked for already. It was about this:";

/** After this many follow-ups in a row the coordinator checks with the user before it starts more. */
export const MAX_FOLLOW_UPS = 3;

/** When Codex is signed out, say, there is no use in looking every few seconds. */
const TRY_AGAIN_MS = 5 * 60_000;
/** The chat's lease, kept in a folder of its own (`live/chat/`), where no thread's lease can be. */
const LEASE = "turn";
/** A turn that was asked to stop and has not by then is ended by closing the agent. */
const STOP_GRACE_MS = 5_000;
const ELSEWHERE = "The coordinator is answering in another VS Code window.";

/**
 * The coordinator chat: one conversation per project with an agent that can read the
 * repository but change nothing. This runs one turn at a time across every window on the
 * project and keeps the log. The work the agent wants done is started for it, or waits for the
 * user's click when they want to be asked; when that work is finished, the agent hears of it.
 * Its changes to the memory follow the memory's own rule (see MemoryService).
 */
export class ChatService {
  private readonly log: ChatLog;
  private readonly leases: TurnLeases;
  private readonly hooks: ChatHooks;
  private turn: Turn | null = null;
  /** The running agent, and how many of the chat's turns it knows: another window can run some too. */
  private live: { session: AgentSession; asked: number } | null = null;
  /** Settled once the last agent that was closed is gone. */
  private closed: Promise<unknown> = Promise.resolve();
  private doing: string | null = null;
  private readonly taking = new Set<string>();
  /** What the last turn asked for that could not be used. The next one is told. */
  private unused: string[] = [];
  /** Finished threads the coordinator has not been told of yet. */
  private readonly finished = new Map<string, Finished>();
  /** What it does by itself failed before it was in the log. It is not tried again before then. */
  private notBefore = 0;
  /** The user's message waits for the turn under way. It goes before any news of finished threads. */
  private waiting = false;
  private disposed = false;
  /** The restart under way. It holds the turn until it is done, so nothing is asked in between. */
  private restarting: Promise<void> | null = null;
  private readonly reports = new KeyedQueue();

  constructor(
    private ws: Workspace,
    private readonly opts: {
      /** The repository's checkout, which the agent reads. */
      cwd: string;
      agent: AgentAdapter;
      hooks: ChatHooks;
      /** This VS Code window's id, as in the threads' leases. */
      window?: string;
      now?: () => Date;
      stopGraceMs?: number;
    },
  ) {
    this.hooks = opts.hooks;
    this.log = new ChatLog(ws.store, opts.now ?? (() => new Date()), opts.hooks);
    this.leases = new TurnLeases(path.join(ws.store.root, "live", "chat"), opts.window ? { window: opts.window } : {});
  }

  /** The same project, opened again: go on with its new memory and threads. */
  use(ws: Workspace): void {
    this.ws = ws;
  }

  /**
   * An open question that is not ours is another window's, and stays so until its end is in the
   * log: `sync` writes that end for a window that died.
   */
  state(): ChatState {
    const { open } = this.log;
    return this.turn ? { running: true, elsewhere: false } : { running: open, elsewhere: open };
  }

  /** Sends the whole conversation, and the reply so far when one is streaming, to a view that just opened. */
  show(): void {
    this.hooks.replaced(this.log.events);
    for (const [itemId, text] of this.turn?.streamed ?? []) this.hooks.delta(itemId, text);
    this.hooks.activity(this.doing);
  }

  /** The answers the user has not seen in any window (see `unseenAnswers`). */
  unseen(): string[][] {
    return unseenAnswers(this.log.events, this.hooks.settings().autoResume);
  }

  /** The user has the conversation in front of them. */
  async seen(): Promise<void> {
    if (this.unseen().length) await this.log.seen();
  }

  /**
   * Asks the coordinator, once it is done with what it is doing. When it cannot take the message
   * this throws with nothing written, so the user keeps their text. Once the message is in the
   * log, a failure ends the turn there.
   */
  async ask(text: string): Promise<void> {
    if (this.waiting) throw new ChatError("Your last message is still waiting for the coordinator.");
    this.waiting = true;
    try {
      while (this.turn) await this.turn.over;
    } finally {
      this.waiting = false;
    }
    if (this.disposed) throw new ChatError("The project was closed before your message was sent.");
    await this.run({ type: "user-message", payload: { text } }, async () => text);
  }

  /** Tells the coordinator that a thread it put to work is done, as soon as it can listen. */
  async report(thread: Finished): Promise<void> {
    this.finished.set(thread.id, thread);
    await this.tellFinished();
  }

  private async tellFinished(): Promise<void> {
    // If another window owns an open turn, sync() wakes us when it ends.
    if (this.turn || this.log.open || this.waiting || this.disposed || !this.hasNews()) return;
    const limit = this.limit();
    if (limit || this.hooks.held?.()) {
      await this.keepNews([...this.finished.values()]);
      // The turn that was stopped comes first, or stays the user's to go on with. Otherwise this
      // would only fail. `goOn` comes back to it, in whichever window is open by then.
      if (limit?.resumesAt && hasReset(limit.resumesAt)) await this.goOn("app");
      return;
    }
    const kept = this.keptNews();
    if (!this.finished.size && Date.now() < this.notBefore) return;
    const threads = [...new Map([...kept, ...this.finished.values()].map((t) => [t.id, t])).values()];
    this.finished.clear();
    // Another window may have told of them in between.
    const still = () => {
      const left = new Set(this.keptNews().map((t) => t.id));
      return kept.every((t) => left.has(t.id));
    };
    try {
      if (await this.run({ type: "threads-finished", payload: { threads } }, () => this.finishedNow(threads), { still })) return;
      for (const t of threads) if (!kept.some((k) => k.id === t.id)) this.finished.set(t.id, t);
    } catch (err) {
      this.notBefore = Date.now() + TRY_AGAIN_MS;
      // Nobody typed this, so nobody is waiting: it is told later, as after another window's turn.
      await this.keepNews(threads.filter((t) => !kept.some((k) => k.id === t.id)));
      this.hooks.log(`the coordinator could not be told that ${threads.map((t) => t.name).join(", ")} finished: ${messageOf(err)}`);
    }
  }

  /** The conversation as it is in the log. */
  history(): readonly ChatEvent[] {
    return this.log.events;
  }

  /** Set when the plan's limit stopped the last turn. */
  limit(): ChatLimit | null {
    return chatLimit(this.log.events, this.hooks.settings().autoResume);
  }

  /** What the last turn is about. */
  about(): "user-message" | "threads-finished" | null {
    return lastAsk(this.log.events)?.type ?? null;
  }

  /** Threads have finished that the coordinator has not been told of. */
  hasNews(): boolean {
    return this.finished.size > 0 || this.keptNews().length > 0;
  }

  private async keepNews(threads: Finished[]): Promise<void> {
    this.finished.clear();
    if (threads.length) await this.log.write([{ type: "news", payload: { threads } }]);
  }

  /** Those among them that the log keeps, as the coordinator could not be told yet. */
  private keptNews(): Finished[] {
    const kept = new Map<string, Finished>();
    for (const e of this.log.events) {
      if (e.type === "news") for (const t of e.payload.threads) kept.set(t.id, t);
      else if (e.type === "threads-finished") for (const t of e.payload.threads) kept.delete(t.id);
    }
    return [...kept.values()];
  }

  /**
   * Goes on with a turn that the plan's limit stopped: once that has reset, or now when the user
   * asked. Then tells of the threads that finished meanwhile. Called every so often, so it does
   * nothing when there is nothing to do.
   */
  async goOn(by: "app" | "user"): Promise<void> {
    if (this.turn || this.waiting || this.disposed) return;
    const still = () => {
      const limit = this.limit();
      return !!limit && (by === "user" || (limit.resumesAt !== null && hasReset(limit.resumesAt)));
    };
    const ask = lastAsk(this.log.events);
    if (!ask || !still()) return this.tellFinished();
    if (by === "app" && Date.now() < this.notBefore) return;
    const about = async () => (ask.type === "user-message" ? ask.payload.text : this.finishedNow(ask.payload.threads));
    try {
      await this.run({ type: "resumed", payload: { by } }, async () => `${GO_ON}\n\n${await about()}`, { report: ask.type === "threads-finished", still });
    } catch (err) {
      // Nobody waits for it when it goes on by itself, and it is tried again later.
      if (by === "user") throw err;
      this.notBefore = Date.now() + TRY_AGAIN_MS;
      this.hooks.log(`the coordinator could not go on after the limit: ${messageOf(err)}`);
    }
  }

  /** Whether the turn that the plan's limit stopped goes on by itself. */
  async setAutoResume(on: boolean): Promise<void> {
    await this.log.sync();
    if (this.limit()) await this.log.write([{ type: "auto-resume", payload: { on } }]);
  }

  /**
   * One turn: `event` starts it in the log, and `words` are what the agent is told. `still` says,
   * once no other window can come in between, whether it is needed after all. False when it was not.
   */
  private async run(
    event: NewChatEvent,
    words: () => Promise<string>,
    { report = event.type === "threads-finished", still }: { report?: boolean; still?: () => boolean } = {},
  ): Promise<boolean> {
    const turn = this.begin(report);
    let before: readonly ChatEvent[];
    this.hooks.state();
    try {
      if (await this.leases.acquire(LEASE)) {
        await this.log.sync();
        throw new ChatError(`${ELSEWHERE} Wait for it to finish, or ask there.`);
      }
      await this.settle();
      if (still && !still()) {
        await this.free(turn);
        return false;
      }
      if (!this.knowsChat()) await this.checkAgent();
      if (turn.stopping) throw new ChatError("Stopped before your message was sent.");
      before = this.log.events;
      turn.asksFirst = !this.hooks.settings().startTasks ? "setting" : turn.report && this.log.followUps >= MAX_FOLLOW_UPS ? "follow-ups" : null;
      await this.log.write([event], () => (turn.logged = true));
    } catch (err) {
      await this.free(turn);
      throw err;
    }
    try {
      const { session, isNew } = await this.agent(turn);
      const message = [await this.context(before, turn, isNew), isNew && earlierChat(before), await words()].filter(Boolean).join("\n\n");
      if (turn.stopping) {
        await this.end(turn, "interrupted", null);
        return true;
      }
      const told = this.unused.length;
      await session.send(message);
      this.unused.splice(0, told);
      // Stop was pressed when there was no turn to stop yet.
      if (turn.stopping) await session.interrupt();
    } catch (err) {
      // A restart that has taken its place ended it, which is no failure.
      await (this.turn === turn ? this.end(turn, "failed", messageOf(err)) : this.end(turn, "interrupted", null));
    }
    return true;
  }

  /** Stops the answer and keeps what has been said of it, even when the agent does not listen. */
  async stop(): Promise<void> {
    const { turn } = this;
    if (!turn) {
      await this.sync();
      if (this.state().elsewhere) throw new ChatError(`${ELSEWHERE} Stop it there.`);
      return;
    }
    // A restart has stopped the answer already, and is over once the agent is gone.
    if (turn.stopping || this.restarting) return;
    turn.stopping = true;
    turn.timer = setTimeout(() => void this.abandon(turn, null), this.opts.stopGraceMs ?? STOP_GRACE_MS);
    await this.live?.session.interrupt().catch((err: unknown) => this.hooks.log(`could not stop the coordinator: ${messageOf(err)}`));
  }

  /**
   * Gives the coordinator a fresh start: a new session that knows the end of the conversation,
   * the memory and the threads. The conversation itself stays. A message that waits is answered
   * by the new session.
   */
  restart(): Promise<void> {
    return (this.restarting ??= this.startAfresh().finally(() => (this.restarting = null)));
  }

  private async startAfresh(): Promise<void> {
    const before = this.turn;
    // Takes the place of the turn it ends at once. Otherwise the message that waits for that turn
    // would begin one of its own, which this would then take the place of.
    const turn = this.begin(false);
    try {
      // What the old agent was doing is over now, though it can take a moment to close.
      this.activity(null);
      if (before) await this.abandon(before, null);
      if (await this.leases.acquire(LEASE)) throw new ChatError(`${ELSEWHERE} Restart it once it finishes.`);
      await this.closeAgent();
      await this.log.sync();
      if (this.log.sessionId) await this.log.write([{ type: "restarted", payload: {} }]);
    } finally {
      await this.free(turn);
    }
  }

  /** Does what a suggestion says, once, however often and in however many windows it is clicked. */
  async take(id: string): Promise<void> {
    if (this.taking.has(id)) return;
    this.taking.add(id);
    try {
      // Another window is doing it right now; the log will say so.
      if (await this.leases.acquire(id)) return;
      const s = await this.suggestion(id);
      if (s) await this.log.write([await this.carryOut(s, "user", (other) => this.taken(other))]);
    } finally {
      this.taking.delete(id);
      await this.leases.release(id);
    }
  }

  /** The thread that a suggestion became, for another that builds on it. Null when there will be none. */
  private taken(id: string): string | null {
    const s = this.log.suggestion(id);
    if (s?.type === "start-thread") throw new ChatError(`Start “${s.name}” first. This task builds on it.`);
    return this.log.answer(id)?.threadId ?? null;
  }

  private async carryOut(s: Suggestion, by: Editor, taken: (id: string) => string | null): Promise<NewChatEvent> {
    let threadId: string;
    if (s.type === "message-thread") {
      threadId = s.threadId;
      await this.hooks.messageThread(threadId, s.text);
    } else {
      const after = s.after && (this.ws.threads?.has(s.after) ? s.after : taken(s.after));
      threadId = await this.hooks.startThread({ ...s, after }, by);
    }
    return { type: "suggestion-done", payload: { suggestionId: s.id, outcome: "taken", threadId, by } };
  }

  /** Puts a section of the memory back as it was before a change the coordinator made. */
  async undoMemory(changeId: string): Promise<void> {
    const change = this.log.events
      .flatMap((e) => (e.type === "agent-message" ? e.payload.memory : []))
      .find((c) => c.undo?.id === changeId);
    if (!change?.undo) throw new ChatError("That change is no longer there.");
    await this.ws.memory.undo(change.heading, change.undo);
    await this.log.write([{ type: "memory-undone", payload: { changeId } }]);
  }

  async dismiss(id: string): Promise<void> {
    if (this.taking.has(id) || !(await this.suggestion(id))) return;
    await this.log.write([{ type: "suggestion-done", payload: { suggestionId: id, outcome: "dismissed", threadId: null, by: "user" } }]);
  }

  /**
   * Reads what other windows wrote, and ends a turn whose window is gone. For when the project
   * opens, when the log changes on disk, and every so often while another window answers.
   */
  async sync(): Promise<void> {
    await this.log.sync();
    // Only one process at a time can have a conversation open, so let go of one that moved on elsewhere.
    if (!this.turn && !this.knowsChat()) await this.closeAgent();
    if (!this.turn && this.log.open && !(await this.leases.acquire(LEASE))) {
      try {
        await this.settle();
      } finally {
        if (!this.turn) await this.leases.release(LEASE);
      }
    }
    if (!this.log.open) await this.tellFinished();
  }

  /** Closes the agent. An answer under way ends in the log with `reason`. */
  async dispose(reason: string): Promise<void> {
    this.disposed = true;
    await this.restarting?.catch(() => undefined);
    if (this.turn) await this.abandon(this.turn, reason);
    await this.closeAgent();
    await this.leases.dispose();
  }

  private begin(report: boolean): Turn {
    let free = () => {};
    const over = new Promise<void>((resolve) => (free = resolve));
    return (this.turn = { logged: false, stopping: false, ended: false, streamed: new Map(), report, asksFirst: null, over, free });
  }

  /** The turn is over, or never began: lets the next one in, here and in every other window. */
  private async free(turn: Turn): Promise<void> {
    clearTimeout(turn.timer);
    // Whoever waits for this turn is told even when a restart has put its own in this one's place.
    if (this.turn !== turn) return turn.free();
    await this.leases.release(LEASE).catch(() => undefined);
    // Stop may have been pressed since. Its timer would close the agent of the next turn.
    clearTimeout(turn.timer);
    // Stop's time can run out just as the turn ends by itself, and a restart can come in between. Then this is another turn by now.
    if (this.turn !== turn) return turn.free();
    this.turn = null;
    turn.free();
    this.activity(null);
    this.hooks.state();
    // A moment later, so whoever waited for the end of this turn hears of it first.
    setTimeout(() => void this.tellFinished(), 0);
  }

  /** Writes the end of the turn, once, after what had streamed in of a message it cut off. */
  private async end(turn: Turn, status: "completed" | "interrupted" | "failed", error: string | null, limit?: PlanLimit | null): Promise<void> {
    if (turn.ended) return;
    turn.ended = true;
    const events: NewChatEvent[] = [];
    for (const [itemId, reply] of turn.streamed) {
      const { text } = readReply(reply, new Set());
      if (text) events.push({ type: "agent-message", payload: { itemId, text, suggestions: [], memory: [] } });
    }
    events.push({ type: "turn-complete", payload: { status, error, ...(limit && { limit }) } });
    try {
      // Free before anyone hears that the turn is over, so an answer to that news goes through.
      await this.log.write(events, () => this.free(turn));
    } catch (err) {
      await this.free(turn);
      this.hooks.failed(err);
    }
  }

  /** Ends the turn now, without waiting for its agent, which is closed. */
  private async abandon(turn: Turn, reason: string | null): Promise<void> {
    turn.stopping = true;
    const closing = this.closeAgent();
    // Its question may be on its way into the log, and then has to end there.
    if (!turn.logged) await this.log.sync().catch(() => undefined);
    await (turn.logged ? this.end(turn, "interrupted", reason) : this.free(turn));
    await closing;
  }

  /** Ends a turn that was left open by a window that closed or crashed. Only while holding the lease. */
  private settle(): Promise<void> {
    return this.log.settle("The VS Code window this was asked in closed before the answer was finished.", () => this.turn?.logged ?? false);
  }

  /** The suggestion, or null when it has been dealt with already, here or in another window. */
  private async suggestion(id: string): Promise<Suggestion | null> {
    await this.log.sync();
    const s = this.log.suggestion(id);
    if (s === undefined) throw new ChatError("That suggestion is no longer there.");
    return s;
  }

  /** What the agent finished saying: its text, the work it wants done, and its changes to the memory. */
  private async said(turn: Turn, itemId: string, reply: string): Promise<void> {
    const { threads } = this.ws;
    const read = readReply(reply, new Set(threads?.list().map((t) => t.id)));
    for (const entry of read.dropped) this.hooks.log(`left out of the coordinator's reply: ${entry}`);
    this.unused.push(...read.dropped);
    const problems = read.garbled
      ? ["(Part of this reply did not work, so a task or a memory change may be missing. Ask again to get it.)"]
      : [];
    const memory = await this.remember(read.memory, problems);
    // Without a repository there is nothing a suggestion could start.
    const suggestions = threads ? read.suggestions : [];
    const text = [read.text, ...problems].filter(Boolean).join("\n\n");
    // Started first and written down together, so the views never show a button for what needs none.
    const done = turn.asksFirst || turn.stopping ? [] : await this.startAll(turn, suggestions);
    await this.log.write([{ type: "agent-message", payload: { itemId, text, suggestions, memory } }, ...done]);
  }

  /** Puts the coordinator's suggestions to work. One that fails stays a card the user can click. */
  private async startAll(turn: Turn, suggestions: readonly Suggestion[]): Promise<NewChatEvent[]> {
    const done: NewChatEvent[] = [];
    const threads = new Map<string, string>();
    for (const s of suggestions) {
      // Work in the user's own folder has no review, so it takes their word: a message, or a click.
      if (turn.report) {
        if (s.type === "start-thread" && s.place === "folder") continue;
        if (s.type === "message-thread") {
          const target = this.ws.threads?.get(s.threadId);
          if (!target || target.place === "folder" || target.markedDone) continue;
        }
      }
      try {
        const event = await this.carryOut(s, "coordinator", (id) => {
          const thread = threads.get(id);
          if (!thread) throw new ChatError("The task it builds on has not started.");
          return thread;
        });
        done.push(event);
        if (event.type === "suggestion-done" && event.payload.threadId) threads.set(s.id, event.payload.threadId);
      } catch (err) {
        this.hooks.failed(err);
      }
    }
    return done;
  }

  private async remember(edits: ReadReply["memory"], problems: string[]): Promise<MemoryChange[]> {
    const changes: MemoryChange[] = [];
    for (const { heading, body, reason } of edits) {
      try {
        const { sections } = await this.ws.memory.view();
        const existing = sections.find((s) => s.heading.toLowerCase() === heading.toLowerCase());
        if (existing?.body.trim() === body) continue;
        const name = existing?.heading ?? heading;
        const ask = !this.hooks.settings().autoMemory;
        const made = await this.ws.memory.writeSection(name, body, "coordinator", { reason, ask });
        const undo = made.applied ? { id: `m-${randomBytes(6).toString("hex")}`, before: made.before, after: body, by: made.by } : null;
        changes.push({ heading: name, applied: made.applied, undo });
      } catch (err) {
        problems.push(`(The memory was not changed. ${messageOf(err)})`);
      }
    }
    return changes;
  }

  /** Refuses the question when the agent cannot run here, and says what to do about it. */
  private async checkAgent(): Promise<void> {
    const { state, message, fix } = await this.opts.agent.detect();
    if (state === "ready") return;
    throw new ChatError(`${message ?? "The agent is not ready."}${fix ? ` Run "${fix}" in a terminal, then send your message again.` : ""}`);
  }

  /** The running agent knows every turn before this one, so it can take the next. */
  private knowsChat(): boolean {
    const before = this.log.asked - (this.turn?.logged ? 1 : 0);
    return this.live !== null && this.live.asked === before && this.live.session.sessionId === this.log.sessionId;
  }

  /** The agent for the turn just begun: the running one, or a new process that resumes its session. */
  private async agent(turn: Turn): Promise<{ session: AgentSession; isNew: boolean }> {
    if (this.live && this.knowsChat()) {
      this.live.asked++;
      return { session: this.live.session, isNew: false };
    }
    await this.closeAgent();
    this.activity("Starting the coordinator");
    const resumeSessionId = this.log.sessionId;
    let session: AgentSession | null = null;
    /** False once this process has been replaced or closed: whatever it still says is not for this chat. */
    const current = () => session !== null && this.live?.session === session;
    const started = await this.opts.agent.start({
      cwd: this.opts.cwd,
      resumeSessionId,
      readOnly: true,
      instructions: async () => coordinatorInstructions(await this.ws.memory.view(), this.ws.store.memoryFile),
      listener: {
        event: (e) => {
          if (session && current()) this.onEvent(e, session);
        },
        delta: (itemId, text) => {
          if (!current() || !this.turn || this.turn.ended) return;
          this.turn.streamed.set(itemId, (this.turn.streamed.get(itemId) ?? "") + text);
          this.hooks.delta(itemId, text);
        },
        activity: (text) => {
          if (current() && this.turn) this.activity(text);
        },
        closed: () => {
          if (!current()) return;
          this.live = null;
          const left = this.turn;
          if (left?.logged) this.inOrder(() => this.end(left, "failed", "The agent stopped before it finished."));
        },
      },
    });
    if (turn.ended || this.turn !== turn) {
      await started.dispose().catch(() => undefined);
      throw new ChatError("The coordinator was stopped while it was starting.");
    }
    session = started;
    this.live = { session, asked: this.log.asked };
    this.activity(null);
    if (session.sessionId !== resumeSessionId) {
      await this.log.write([{ type: "session-started", payload: { sessionId: session.sessionId, role: ROLE_ID } }]);
    }
    return { session, isNew: !session.resumed };
  }

  private onEvent(e: AgentEvent, session: AgentSession): void {
    const { turn } = this;
    if (!turn) return;
    switch (e.type) {
      case "agent-message":
        return this.inOrder(async () => {
          if (turn.ended) return;
          await this.said(turn, e.payload.itemId, e.payload.text);
          turn.streamed.delete(e.payload.itemId);
        });
      case "usage":
        return this.inOrder(async () => {
          if (!turn.ended) await this.log.write([{ type: "usage", payload: { usage: e.payload.usage } }]);
        });
      case "turn-complete":
        return this.inOrder(() => this.end(turn, e.payload.status, e.payload.error, e.payload.limit));
      case "approval-request":
        // An agent that may only read has nothing to ask for; if it does anyway, it is not kept waiting.
        session.respond(e.payload.requestId, "deny");
    }
  }

  /** Handles what the agent reports one thing at a time, so the end of a turn never overtakes its reply. */
  private inOrder(task: () => Promise<void>): void {
    this.reports.run("agent", task).catch((err: unknown) => this.hooks.failed(err));
  }

  /** Resolves once the agent is gone, also when it was already being closed: see `sync`. */
  private async closeAgent(): Promise<void> {
    if (this.live) this.closed = this.live.session.dispose().catch(() => undefined);
    this.live = null;
    await this.closed;
  }

  private activity(text: string | null): void {
    this.doing = text;
    this.hooks.activity(text);
  }

  /** What the coordinator is shown of the project with each turn. `before` is the conversation up to it, which a new session has no record of. */
  private async context(before: readonly ChatEvent[], turn: Turn, isNew: boolean): Promise<string> {
    const { threads, memory } = this.ws;
    const briefs = threads && threads.list().map((thread) => ({ thread, changes: this.hooks.changesOf(thread.id) }));
    // Since the last turn that was answered: one that ended before the agent got to it told it nothing.
    const answered = before.findLastIndex((e) => e.type === "agent-message" || (e.type === "turn-complete" && e.payload.status === "completed"));
    const since = before.slice(before.slice(0, answered + 1).findLastIndex(startsTurn) + 1);
    const undone = since.flatMap((e) => (e.type === "memory-undone" ? [e.payload.changeId] : []));
    const headings = before.flatMap((e) =>
      e.type === "agent-message" ? e.payload.memory.filter((c) => c.undo && undone.includes(c.undo.id)).map((c) => c.heading) : [],
    );
    const news = new Set(isNew ? before : since);
    const open: string[] = [];
    const dismissed: string[] = [];
    const answers = new Map(before.flatMap((e) => (e.type === "suggestion-done" ? [[e.payload.suggestionId, e] as const] : [])));
    for (const s of before.flatMap((e) => (e.type === "agent-message" ? e.payload.suggestions : []))) {
      const card = s.type === "start-thread" ? s.name : `message to ${s.threadId}`;
      const answer = answers.get(s.id);
      if (!answer) {
        // A message that its task can no longer get waits for nothing.
        const target = s.type === "message-thread" ? briefs?.find((b) => b.thread.id === s.threadId)?.thread : null;
        if (s.type === "start-thread" || (target && target.status !== "archived" && !target.merged)) open.push(card);
      }
      else if (answer.payload.outcome === "dismissed" && news.has(answer)) dismissed.push(card);
    }
    return projectContext(briefs, await memory.view(), { asksFirst: turn.asksFirst, undone: [...new Set(headings)], open, dismissed, unused: [...this.unused] });
  }

  /** The finished threads, with all of what each said last. */
  private async finishedNow(done: readonly Finished[]): Promise<string> {
    const { threads } = this.ws;
    const lines = done.map(async ({ id, name, status }) => {
      const t = threads?.has(id) ? threads.get(id) : null;
      const log = t ? (await threads!.events(id)).records : [];
      const last = log.findLast((e) => e.type === "agent-message");
      return { id, name, status, said: last?.type === "agent-message" ? last.payload.text : null, note: t?.note ?? null, changes: this.hooks.changesOf(id) };
    });
    return finishedTasks(await Promise.all(lines));
  }
}
