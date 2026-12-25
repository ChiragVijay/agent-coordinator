import * as path from "node:path";
import type { ChatEvent, ChatState, MemoryChange, Suggestion } from "../chat";
import type { DiffStats } from "../diff";
import type { AgentEvent } from "../schema";
import type { AgentAdapter, AgentSession } from "./agent";
import { ChatLog, type NewChatEvent } from "./chatLog";
import { coordinatorInstructions, earlierChat, projectContext, type ReadReply, readReply, type ThreadBrief } from "./coordinatorPrompt";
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
  /** Creates a thread for a suggestion and returns its id. Its task follows through `messageThread`. */
  createThread(name: string): Promise<string>;
  messageThread(threadId: string, text: string): Promise<void>;
  /** What the thread has changed so far, when that is known. */
  changesOf(threadId: string): DiffStats | null;
  /** Something failed that nobody is waiting for. */
  failed(err: unknown): void;
  /** A line for the output channel. */
  log(line: string): void;
}

/** One question to the coordinator, from the moment it is asked until its answer is in the log. */
interface Turn {
  /** The question is in the log, so the turn has to end there too. */
  logged: boolean;
  stopping: boolean;
  ended: boolean;
  /** Text that has streamed in of messages that are not finished yet. */
  streamed: Map<string, string>;
  timer?: NodeJS.Timeout;
}

/** The chat's lease, kept in a folder of its own (`live/chat/`), where no thread's lease can be. */
const LEASE = "turn";
/** A turn that was asked to stop and has not by then is ended by closing the agent. */
const STOP_GRACE_MS = 5_000;
const ELSEWHERE = "The coordinator is answering in another VS Code window.";

/**
 * The coordinator chat: one conversation per project with an agent that can read the
 * repository but change nothing. This runs one turn at a time across every window on the
 * project and keeps the log. What the agent wants done comes out as suggestions the user
 * clicks, and as changes to the memory, which follow the memory's own rule (see MemoryService).
 */
export class ChatService {
  private readonly log: ChatLog;
  private readonly leases: TurnLeases;
  private readonly hooks: ChatHooks;
  private turn: Turn | null = null;
  /** The running agent, and how many of the chat's questions it knows: another window can ask some too. */
  private live: { session: AgentSession; asked: number } | null = null;
  /** Settled once the last agent that was closed is gone. */
  private closed: Promise<unknown> = Promise.resolve();
  private doing: string | null = null;
  private readonly taking = new Set<string>();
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
    const { open, previous } = this.log;
    return this.turn ? { running: true, elsewhere: false, previous: false } : { running: open, elsewhere: open, previous };
  }

  /** Sends the whole conversation, and the reply so far when one is streaming, to a view that just opened. */
  show(): void {
    this.hooks.replaced(this.log.events);
    for (const [itemId, text] of this.turn?.streamed ?? []) this.hooks.delta(itemId, text);
    this.hooks.activity(this.doing);
  }

  /**
   * Asks the coordinator. When it cannot take the question now this throws with nothing written,
   * so the user keeps their text. Once the question is in the log, a failure ends the turn there.
   */
  async ask(text: string): Promise<void> {
    if (this.turn) throw new ChatError("The coordinator is still answering. Wait for it, or stop it first.");
    const turn = this.begin();
    let before: readonly ChatEvent[];
    this.hooks.state();
    try {
      if (await this.leases.acquire(LEASE)) throw new ChatError(`${ELSEWHERE} Wait for it to finish, or ask there.`);
      await this.settle();
      if (!this.knowsChat()) await this.checkAgent();
      if (turn.stopping) throw new ChatError("Stopped before your message was sent.");
      before = this.log.events;
      await this.log.write([{ type: "user-message", payload: { text } }], () => (turn.logged = true));
    } catch (err) {
      await this.free(turn);
      throw err;
    }
    try {
      const { session, isNew } = await this.agent(turn);
      const message = [await this.context(), isNew && earlierChat(before), text].filter(Boolean).join("\n\n");
      if (turn.stopping) return await this.end(turn, "interrupted", null);
      await session.send(message);
      // Stop was pressed when there was no turn to stop yet.
      if (turn.stopping) await session.interrupt();
    } catch (err) {
      await this.end(turn, "failed", messageOf(err));
    }
  }

  /** Stops the answer and keeps what has been said of it, even when the agent does not listen. */
  async stop(): Promise<void> {
    const { turn } = this;
    if (!turn) {
      await this.sync();
      if (this.state().elsewhere) throw new ChatError(`${ELSEWHERE} Stop it there.`);
      return;
    }
    if (turn.stopping) return;
    turn.stopping = true;
    turn.timer = setTimeout(() => void this.abandon(turn, null), this.opts.stopGraceMs ?? STOP_GRACE_MS);
    await this.live?.session.interrupt().catch((err: unknown) => this.hooks.log(`could not stop the coordinator: ${messageOf(err)}`));
  }

  /** Starts the conversation over. Memory, threads and the old log stay. */
  async newChat(): Promise<void> {
    if (this.turn) await this.abandon(this.turn, null);
    await this.changeLogs("Start a new chat", () => this.log.startOver());
  }

  /** Undoes `newChat`: the chat before this one carries on, as long as nothing was asked in this one. */
  async previousChat(): Promise<void> {
    if (this.turn) throw new ChatError("The coordinator is still answering. Wait for it, or stop it first.");
    await this.changeLogs("Go back", async () => {
      if (!(await this.log.comeBack())) throw new ChatError("There is no earlier chat to go back to.");
    });
  }

  /** Counts as a turn, so nothing is asked while the logs change places. */
  private async changeLogs(what: string, change: () => Promise<void>): Promise<void> {
    const turn = this.begin();
    try {
      if (await this.leases.acquire(LEASE)) throw new ChatError(`${ELSEWHERE} ${what} once it finishes.`);
      await this.closeAgent();
      await change();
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
      if (s?.type === "message-thread") {
        await this.hooks.messageThread(s.threadId, s.text);
        await this.suggestionDone(id, "taken", s.threadId);
      } else if (s) {
        const threadId = await this.hooks.createThread(s.name);
        // The thread is there from now on, whether or not its agent takes the task.
        await this.suggestionDone(id, "taken", threadId);
        await this.hooks.messageThread(threadId, s.task);
      }
    } finally {
      this.taking.delete(id);
      await this.leases.release(id);
    }
  }

  async dismiss(id: string): Promise<void> {
    if (!this.taking.has(id) && (await this.suggestion(id))) await this.suggestionDone(id, "dismissed", null);
  }

  /**
   * Reads what other windows wrote, and ends a turn whose window is gone. For when the project
   * opens, when the log changes on disk, and every so often while another window answers.
   */
  async sync(): Promise<void> {
    await this.log.sync();
    // Only one process at a time can have a conversation open, so let go of one that moved on elsewhere.
    if (!this.turn && !this.knowsChat()) await this.closeAgent();
    if (this.turn || !this.log.open || (await this.leases.acquire(LEASE))) return;
    try {
      await this.settle();
    } finally {
      if (!this.turn) await this.leases.release(LEASE);
    }
  }

  /** Closes the agent. An answer under way ends in the log with `reason`. */
  async dispose(reason: string): Promise<void> {
    if (this.turn) await this.abandon(this.turn, reason);
    await this.closeAgent();
    await this.leases.dispose();
  }

  private begin(): Turn {
    return (this.turn = { logged: false, stopping: false, ended: false, streamed: new Map() });
  }

  /** The turn is over, or never began: lets the next question in, here and in every other window. */
  private async free(turn: Turn): Promise<void> {
    clearTimeout(turn.timer);
    if (this.turn !== turn) return;
    this.turn = null;
    await this.leases.release(LEASE).catch(() => undefined);
    this.activity(null);
    this.hooks.state();
  }

  /** Writes the end of the turn, once, after what had streamed in of a message it cut off. */
  private async end(turn: Turn, status: "completed" | "interrupted" | "failed", error: string | null): Promise<void> {
    if (turn.ended) return;
    turn.ended = true;
    const events: NewChatEvent[] = [];
    for (const [itemId, reply] of turn.streamed) {
      const { text } = readReply(reply, new Set());
      if (text) events.push({ type: "agent-message", payload: { itemId, text, suggestions: [], memory: [] } });
    }
    events.push({ type: "turn-complete", payload: { status, error } });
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
    if (s === undefined) throw new ChatError("That suggestion belongs to an earlier chat.");
    return s;
  }

  private suggestionDone(suggestionId: string, outcome: "taken" | "dismissed", threadId: string | null): Promise<void> {
    return this.log.write([{ type: "suggestion-done", payload: { suggestionId, outcome, threadId } }]);
  }

  /** What the agent finished saying: its text, its suggestions, and its changes to the memory. */
  private async said(itemId: string, reply: string): Promise<void> {
    const { threads } = this.ws;
    const read = readReply(reply, new Set(threads?.list().map((t) => t.id)));
    for (const entry of read.dropped) this.hooks.log(`left out of the coordinator's reply: ${entry}`);
    const problems = read.garbled
      ? ["(Part of this reply could not be read, so a suggestion or a change to the memory may be missing. Ask again to get it.)"]
      : [];
    const memory = await this.remember(read.memory, problems);
    // Without a repository there is nothing a suggestion could start.
    const suggestions = threads ? read.suggestions : [];
    const text = [read.text, ...problems].filter(Boolean).join("\n\n");
    await this.log.write([{ type: "agent-message", payload: { itemId, text, suggestions, memory } }]);
  }

  private async remember(edits: ReadReply["memory"], problems: string[]): Promise<MemoryChange[]> {
    const changes: MemoryChange[] = [];
    for (const { heading, body, reason } of edits) {
      try {
        const { sections } = await this.ws.memory.view();
        const existing = sections.find((s) => s.heading.toLowerCase() === heading.toLowerCase());
        if (existing?.body.trim() === body) continue;
        const name = existing?.heading ?? heading;
        const { applied } = await this.ws.memory.writeSection(name, body, "coordinator", reason);
        changes.push({ heading: name, applied });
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

  /** The running agent knows every question asked before this one, so it can take the next. */
  private knowsChat(): boolean {
    const before = this.log.asked - (this.turn?.logged ? 1 : 0);
    return this.live !== null && this.live.asked === before && this.live.session.sessionId === this.log.sessionId;
  }

  /** The agent for the question just asked: the running one, or a new process that resumes its session. */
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
      await this.log.write([{ type: "session-started", payload: { sessionId: session.sessionId } }]);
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
          await this.said(e.payload.itemId, e.payload.text);
          turn.streamed.delete(e.payload.itemId);
        });
      case "usage":
        return this.inOrder(async () => {
          if (!turn.ended) await this.log.write([{ type: "usage", payload: { usage: e.payload.usage } }]);
        });
      case "turn-complete":
        return this.inOrder(() => this.end(turn, e.payload.status, e.payload.error));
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

  /** What the coordinator is shown of the project with each question. */
  private async context(): Promise<string> {
    const { threads, memory } = this.ws;
    const brief = async (thread: ThreadBrief["thread"]): Promise<ThreadBrief> => {
      const log = thread.status === "archived" ? [] : (await threads!.events(thread.id)).records;
      const said = log.flatMap((e) => (e.type === "agent-message" ? [e.payload.text] : [])).at(-1) ?? null;
      return { thread, changes: this.hooks.changesOf(thread.id), said };
    };
    return projectContext(threads && (await Promise.all(threads.list().map(brief))), await memory.view());
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
