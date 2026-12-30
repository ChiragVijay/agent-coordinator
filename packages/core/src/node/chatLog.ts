import { type ChatEvent, startsTurn, type Suggestion } from "../chat";
import { unseenAnswers } from "../needs";
import { ROLE_ID } from "./coordinatorPrompt";
import { KeyedQueue } from "./fsutil";
import type { Store } from "./store";

type Payload<E> = E extends { type: infer T; payload: infer P } ? { type: T; payload: P } : never;
/** An event before the log stamps its version and time. */
export type NewChatEvent = Payload<ChatEvent>;

/**
 * The coordinator chat's log (`chat.jsonl`) as last read. Every window on the project appends to
 * it, so what is written here is read back from the file, with whatever others added in between.
 */
export class ChatLog {
  events: readonly ChatEvent[] = [];
  /** How far into the file this has read, in bytes: the chat only ever grows. */
  private end = 0;
  private readonly queue = new KeyedQueue();

  constructor(
    private readonly store: Store,
    private readonly now: () => Date,
    private readonly tell: {
      /** New events, written here or by another window. */
      changed(events: readonly ChatEvent[]): void;
      /** The log is another one now: the file was replaced or deleted. */
      replaced(events: readonly ChatEvent[]): void;
    },
  ) {}

  /** Reads what other windows wrote. */
  sync(): Promise<void> {
    return this.queue.run("log", () => this.read());
  }

  /** Adds events. `then` runs once they are in the log, before anyone hears of them. */
  write(events: readonly NewChatEvent[], then?: () => unknown): Promise<void> {
    return this.queue.run("log", async () => {
      for (const e of events) await this.append(e);
      await this.read(then);
    });
  }

  /** Ends a turn its window left open, unless `ours` says that it is being answered here after all. */
  settle(error: string, ours: () => boolean): Promise<void> {
    return this.queue.run("log", async () => {
      await this.read();
      if (!this.open || ours()) return;
      await this.append({ type: "turn-complete", payload: { status: "interrupted", error } });
      await this.read();
    });
  }

  /** Notes that the user has seen the conversation, when it had an answer that was new to them. */
  seen(): Promise<void> {
    return this.queue.run("log", async () => {
      await this.read();
      if (!unseenAnswers(this.events, false).length) return;
      await this.append({ type: "seen", payload: {} });
      await this.read();
    });
  }

  /** The last turn has no end yet: it is being answered, or was when its window went away. */
  get open(): boolean {
    const last = this.events.findLast((e) => startsTurn(e) || e.type === "turn-complete");
    return !!last && startsTurn(last);
  }

  /**
   * The agent's own id for this conversation, to resume it by. Null after an update that changed
   * the coordinator's instructions: an agent keeps the ones its session began with, so a resumed
   * one would go on answering in a way this version may not read.
   */
  get sessionId(): string | null {
    const e = this.events.findLast((x) => x.type === "session-started" || x.type === "restarted");
    return e?.type === "session-started" && e.payload.role === ROLE_ID ? e.payload.sessionId : null;
  }

  /** How many turns there have been. */
  get asked(): number {
    return this.events.filter(startsTurn).length;
  }

  /** The suggestion, or null once it has been taken or dismissed. Undefined when there is none by that id. */
  suggestion(id: string): Suggestion | null | undefined {
    if (this.answer(id)) return null;
    return this.events.flatMap((e) => (e.type === "agent-message" ? e.payload.suggestions : [])).find((s) => s.id === id);
  }

  /** What became of a suggestion. */
  answer(id: string): Extract<ChatEvent, { type: "suggestion-done" }>["payload"] | undefined {
    for (const e of this.events) if (e.type === "suggestion-done" && e.payload.suggestionId === id) return e.payload;
    return undefined;
  }

  /** How often the coordinator put threads to work after others had finished, since it last heard from the user. */
  get followUps(): number {
    let count = 0;
    let counting = false;
    for (const e of this.events) {
      if (e.type === "threads-finished") counting = true;
      else if (e.type === "user-message" || (e.type === "suggestion-done" && e.payload.by === "user")) {
        count = 0;
        counting = false;
      } else if (counting && e.type === "suggestion-done") {
        count++;
        counting = false;
      }
    }
    return count;
  }

  private append(e: NewChatEvent): Promise<void> {
    return this.store.appendChat({ v: 1, ts: this.now().toISOString(), ...e });
  }

  private async read(then?: () => unknown): Promise<void> {
    const tail = await this.store.readChatFrom(this.end);
    this.end = tail.end;
    if (tail.reset) this.events = tail.records;
    else if (tail.records.length) this.events = [...this.events, ...tail.records];
    await then?.();
    if (tail.reset) this.tell.replaced(this.events);
    else if (tail.records.length) this.tell.changed(tail.records);
  }
}
