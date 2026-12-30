import * as vscode from "vscode";
import { type HostMessage, setupWaits, type Thread, type ThreadEvent } from "@agent-coordinator/core";

/** Long enough for a burst of questions, or a turn that goes straight on to the next, to settle. */
const SETTLE_MS = 800;
/** Limits this close together are the same one to the user. */
const SAME_MS = 30 * 60_000;
/** The places of the coordinator and the plan among the threads' timers; no thread's id looks like this. */
const COORDINATOR = "(coordinator)";
const PLAN = "(plan)";

/**
 * Tells the user that a thread waits for them or is done, or that the coordinator answered, when
 * they are not looking: a VS Code notification, at most one for each thing that happened.
 * Commands and other text from the agent stay out of it, because VS Code makes links in a
 * notification clickable, and such a link can run a command.
 */
export class Attention implements vscode.Disposable {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** Threads whose open question the user has been told about. */
  private readonly told = new Set<string>();
  /** When the user was last told that the plan ran out, and until when. */
  private last: { at: number; until: number | null; why: string } | null = null;

  constructor(
    private readonly find: (threadId: string) => Thread | null,
    private readonly looking: () => boolean,
    private readonly open: (page: HostMessage) => void,
  ) {}

  /** Something happened on a thread this window runs. */
  events(threadId: string, events: readonly ThreadEvent[]): void {
    if (this.find(threadId)?.status !== "awaiting-approval") this.told.delete(threadId);
    const status = events.find((e) => e.type === "turn-complete")?.payload.status;
    // Every thread stops on the plan's limit at once: that is one piece of news (see `planRanOut`).
    if (status === "failed" && this.find(threadId)?.limited) return clearTimeout(this.timers.get(threadId));
    // The user stopped it, and what it asked goes with it.
    if (status === "interrupted") clearTimeout(this.timers.get(threadId));
    else if (status || events.some((e) => e.type === "approval-request")) {
      this.soon(threadId, () => this.tell(threadId, status === "failed"));
    } else if (events.some((e) => e.type === "setup")) {
      const t = this.find(threadId);
      if (t && setupWaits(t)) this.soon(threadId, () => this.show(`${plain(t.name)} needs you to finish its setup.`, true, { type: "openThread", id: threadId }));
    }
  }

  /** The coordinator is done answering in this window: the user, or (`unasked`) the news of finished threads. */
  answered(failed: boolean, unasked: boolean): void {
    this.soon(COORDINATOR, () =>
      this.show(failed ? "The coordinator could not answer." : unasked ? "The coordinator has news for you." : "The coordinator has answered.", failed, { type: "navigate", view: "chat" }),
    );
  }

  /**
   * The plan ran out, or (`why`) that of one model. `resumesAt` is when work goes on by itself, or
   * null when that waits for the user. Tasks can stop on it minutes apart, and be refused again
   * right after the reset: that is no news.
   */
  planRanOut(resumesAt: string | null, why: "plan" | "model" | "error" = "plan"): void {
    const now = Date.now();
    const until = resumesAt === null ? null : Date.parse(resumesAt);
    const { last } = this;
    if (last && why === last.why && (until === null || last.until === null ? until === last.until && now - last.at < SAME_MS : Math.abs(until - last.until) < SAME_MS)) return;
    // It is about to be tried again, and the user knows of the limit before it.
    if (why === "error") return;
    this.last = { at: now, until, why };
    const when = resumesAt && new Date(resumesAt).toLocaleString(undefined, { ...(new Date(resumesAt).toDateString() !== new Date().toDateString() && { month: "short", day: "numeric" }), hour: "numeric", minute: "2-digit" });
    this.soon(PLAN, () =>
      this.show(when ? `${why === "model" ? "A model's usage limit is reached" : "Your Codex plan has run out"}. Work goes on by itself after it resets, at ${when}.` : why === "model" ? "A model's usage limit is reached, so a task has stopped." : "Codex's usage limit is reached, so work has stopped.", true, { type: "navigate", view: "threads" }),
    );
  }

  mergeFailed(threadId: string): void {
    const t = this.find(threadId);
    if (t) this.soon(threadId, () => this.show(`${plain(t.name)} could not be merged.`, true, { type: "openThread", id: threadId, review: true }));
  }

  private soon(key: string, tell: () => Promise<void> | void): void {
    clearTimeout(this.timers.get(key));
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        if (!this.looking()) void tell();
      }, SETTLE_MS),
    );
  }

  private tell(threadId: string, failed: boolean): Promise<void> | void {
    const t = this.find(threadId);
    if (!t || t.status === "running") return;
    const waiting = t.status === "awaiting-approval";
    if (waiting && this.told.has(threadId)) return;
    // The coordinator hears of the work it gave out, and speaks up when there is something to say.
    if (!waiting && !failed && t.askedBy === "coordinator") return;
    if (waiting) this.told.add(threadId);
    const name = plain(t.name);
    const text = waiting ? `${name} is waiting for your approval.` : failed ? `${name} stopped with an error.` : `${name} is done.`;
    return this.show(text, failed && !waiting, { type: "openThread", id: threadId });
  }

  private async show(text: string, failed: boolean, page: HostMessage): Promise<void> {
    const choice = await (failed ? vscode.window.showWarningMessage(text, "Open") : vscode.window.showInformationMessage(text, "Open"));
    if (choice) this.open(page);
  }

  dispose(): void {
    for (const t of this.timers.values()) clearTimeout(t);
  }
}

/** A thread's name can come from the coordinator, so it must not form a link either. */
const plain = (name: string): string => name.replaceAll("](", "] (");
