import type { HostMessage, ThreadEvent } from "@agent-coordinator/core";

/** How often the views hear about streaming text: often enough to look continuous. */
const BEAT_MS = 50;

interface Live {
  /** Text of messages still being written, whole, and how much of it the views have. */
  text: Map<string, { all: string; sent: number }>;
  activity: string | null;
  sentActivity: string | null;
}

/**
 * What agents are saying and doing right now, which changes far more often than anyone can see.
 * The views get what is new once per beat. The whole of it is kept until the finished message is
 * in the log, for a sidebar that opens half-way through (VS Code drops its page while hidden).
 */
export class LiveStream {
  private readonly threads = new Map<string, Live>();
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly post: (message: HostMessage) => void) {}

  delta(threadId: string, itemId: string, text: string): void {
    const live = this.live(threadId);
    const item = live.text.get(itemId);
    if (item) item.all += text;
    else live.text.set(itemId, { all: text, sent: 0 });
    this.schedule();
  }

  activity(threadId: string, text: string | null): void {
    this.live(threadId).activity = text;
    this.schedule();
  }

  /** Says at once what a thread is doing, for one the views are about to hear of. */
  activityNow(threadId: string, text: string): void {
    this.live(threadId).activity = text;
    this.flush();
  }

  /** Call before sending a thread's new events: finished messages take the place of their text. */
  stored(threadId: string, events: readonly ThreadEvent[]): void {
    const live = this.threads.get(threadId);
    for (const e of events) {
      if (e.type === "agent-message") live?.text.delete(e.payload.itemId);
      else if (e.type === "turn-complete") live?.text.clear();
    }
  }

  /**
   * A view has just opened and has nothing yet: the next beat starts from the beginning. Call this
   * the moment it can be sent messages, or a beat in between would give it a piece out of order.
   */
  rewind(): void {
    for (const live of this.threads.values()) {
      live.sentActivity = null;
      for (const item of live.text.values()) item.sent = 0;
    }
    this.schedule();
  }

  dispose(): void {
    clearTimeout(this.timer);
  }

  private live(threadId: string): Live {
    let live = this.threads.get(threadId);
    if (!live) this.threads.set(threadId, (live = { text: new Map(), activity: null, sentActivity: null }));
    return live;
  }

  private schedule(): void {
    this.timer ??= setTimeout(() => this.flush(), BEAT_MS);
  }

  private flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const [threadId, live] of this.threads) {
      for (const [itemId, item] of live.text) {
        if (item.sent === item.all.length) continue;
        this.post({ type: "delta", threadId, itemId, text: item.all.slice(item.sent) });
        item.sent = item.all.length;
      }
      if (live.activity !== live.sentActivity) {
        this.post({ type: "activity", threadId, text: live.activity });
        live.sentActivity = live.activity;
      }
      if (!live.text.size && live.activity === null) this.threads.delete(threadId);
    }
  }
}
