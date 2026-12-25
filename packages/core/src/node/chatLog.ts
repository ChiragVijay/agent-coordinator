import type { ChatEvent, Suggestion } from "../chat";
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
  /** This chat is empty, and there is an earlier one to go back to. */
  previous = false;
  private readonly queue = new KeyedQueue();

  constructor(
    private readonly store: Store,
    private readonly now: () => Date,
    private readonly tell: {
      /** New events, written here or by another window. */
      changed(events: readonly ChatEvent[]): void;
      /** The log is another one now: a new chat was started, here or in another window. */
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

  /** Starts an empty log. The old one stays in the project's folder under another name. */
  startOver(): Promise<void> {
    return this.queue.run("log", async () => {
      await this.store.setChatAside(this.now());
      await this.read();
    });
  }

  /** Goes back to the chat that was set aside last. False when this one is not empty, or there is none. */
  comeBack(): Promise<boolean> {
    return this.queue.run("log", async () => {
      await this.read();
      if (this.events.length || !(await this.store.bringChatBack())) return false;
      this.events = await this.store.readChat();
      this.previous = false;
      this.tell.replaced(this.events);
      return true;
    });
  }

  /** The last question has no end yet: it is being answered, or was when its window went away. */
  get open(): boolean {
    return this.last("user-message", "turn-complete")?.type === "user-message";
  }

  /** The agent's own id for this conversation, to resume it by. */
  get sessionId(): string | null {
    const e = this.last("session-started");
    return e?.type === "session-started" ? e.payload.sessionId : null;
  }

  /** How many questions have been asked in this chat. */
  get asked(): number {
    return this.events.filter((e) => e.type === "user-message").length;
  }

  /** The suggestion, or null once it has been taken or dismissed. Undefined when this chat has none by that id. */
  suggestion(id: string): Suggestion | null | undefined {
    if (this.events.some((e) => e.type === "suggestion-done" && e.payload.suggestionId === id)) return null;
    return this.events.flatMap((e) => (e.type === "agent-message" ? e.payload.suggestions : [])).find((s) => s.id === id);
  }

  private last(...types: ChatEvent["type"][]): ChatEvent | undefined {
    return this.events.filter((e) => types.includes(e.type)).at(-1);
  }

  private append(e: NewChatEvent): Promise<void> {
    return this.store.appendChat({ v: 1, ts: this.now().toISOString(), ...e });
  }

  private async read(then?: () => unknown): Promise<void> {
    const before = this.events;
    const now = (this.events = await this.store.readChat());
    this.previous = !now.length && (await this.store.hasChatAside());
    await then?.();
    const grew = now.length >= before.length && (!before[0] || JSON.stringify(now[0]) === JSON.stringify(before[0]));
    if (!grew) this.tell.replaced(now);
    else if (now.length > before.length) this.tell.changed(now.slice(before.length));
  }
}
