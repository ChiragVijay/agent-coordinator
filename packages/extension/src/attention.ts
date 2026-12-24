import * as vscode from "vscode";
import type { Thread, ThreadEvent } from "@agent-coordinator/core";

/** Long enough for a burst of questions, or a turn that goes straight on to the next, to settle. */
const SETTLE_MS = 800;

/**
 * Tells the user that a thread waits for them or is done, when they are not looking: a VS Code
 * notification, at most one for each thing that happened. Commands and other text from the agent
 * stay out of it: VS Code turns links in a notification into buttons that can run commands.
 */
export class Attention implements vscode.Disposable {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** Threads whose open question the user has been told about. */
  private readonly told = new Set<string>();

  constructor(
    private readonly find: (threadId: string) => Thread | null,
    private readonly looking: () => boolean,
    private readonly open: (threadId: string) => void,
  ) {}

  /** Something happened on a thread this window runs. */
  events(threadId: string, events: readonly ThreadEvent[]): void {
    if (this.find(threadId)?.status !== "awaiting-approval") this.told.delete(threadId);
    const ended = events.find((e) => e.type === "turn-complete");
    // An interrupted turn is the user's own doing.
    if (ended ? ended.payload.status === "interrupted" : !events.some((e) => e.type === "approval-request")) return;
    clearTimeout(this.timers.get(threadId));
    this.timers.set(threadId, setTimeout(() => void this.tell(threadId, ended?.payload.status === "failed"), SETTLE_MS));
  }

  private async tell(threadId: string, failed: boolean): Promise<void> {
    this.timers.delete(threadId);
    const t = this.find(threadId);
    if (!t || t.status === "running" || this.looking()) return;
    const waiting = t.status === "awaiting-approval";
    if (waiting && this.told.has(threadId)) return;
    if (waiting) this.told.add(threadId);
    // A thread's name can come from the coordinator, so it must not form a link either.
    const name = t.name.replaceAll("](", "] (");
    const choice = await (failed && !waiting
      ? vscode.window.showWarningMessage(`${name} stopped with an error.`, "Open")
      : vscode.window.showInformationMessage(waiting ? `${name} is waiting for your approval.` : `${name} is done.`, "Open"));
    if (choice === "Open") this.open(threadId);
  }

  dispose(): void {
    for (const t of this.timers.values()) clearTimeout(t);
  }
}
