import { count, joined } from "./ids";
import { limitAfter, resetAfter, triesAfter } from "./limits";
import type { Thread, ThreadEvent, ThreadStatus } from "./schema";

/**
 * Folds one event into a thread snapshot. The snapshot file (`<id>.json`) is only a cache:
 * replaying the log from the start with this function must always give the same thread.
 */
export function applyEvent(thread: Thread | null, event: ThreadEvent): Thread | null {
  if (event.type === "thread-created") return { ...event.payload, updatedAt: event.ts };
  if (!thread) return null;
  const t = { ...thread, updatedAt: event.ts };
  switch (event.type) {
    case "thread-renamed":
      return { ...t, name: event.payload.name };
    case "model-changed":
      return { ...t, model: event.payload.model };
    case "status-changed":
      return {
        ...t,
        status: event.payload.status,
        keptReason: event.payload.status === "archived" ? t.keptReason : null,
        // Restored to look at it, it must not go on by itself.
        ...(event.payload.status === "archived" && OVER),
      };
    case "worktree-removed":
      return {
        ...t,
        worktreePath: null,
        keptReason: null,
        branch: event.payload.branchDeleted ? null : t.branch,
        // What was merged stays merged, whatever happens to the thread's own copy afterwards.
        discarded: t.discarded || (event.payload.discarded && !t.merged),
      };
    case "worktree-kept":
      return { ...t, keptReason: event.payload.reason };
    case "worktree-restored":
      return { ...t, ...event.payload, keptReason: null };
    case "worktree-created":
      return { ...t, ...event.payload };
    case "setup": {
      const { result, note } = event.payload;
      return { ...t, setup: result === "done" || result === "skipped" ? null : result, note, markedDone: false };
    }
    case "queued": {
      const { added, ...message } = event.payload;
      const { text, after } = added === undefined ? message : { text: joined(t.queued?.text, added), after: t.queued?.after ?? null };
      // 0.2.0 hands on what a message that was taken back waits for, which is its own task.
      return text
        ? { ...t, queued: { text, by: message.by, after: after === t.id ? null : after }, takenBack: undefined, markedDone: false }
        : { ...t, queued: null, takenBack: true, markedDone: false };
    }
    case "marked-done":
      return { ...t, markedDone: event.payload.done, ...(event.payload.done && OVER) };
    case "user-message":
      return { ...t, note: null, queued: null, takenBack: undefined, askedBy: event.payload.by, markedDone: false, ...OVER };
    case "agent-message":
      return { ...gotOn(t), said: start(event.payload.text) || t.said };
    case "tool-call":
    case "file-change":
      return gotOn(t);
    case "resumed":
      // Still paused until its turn begins, so a window that closes right here loses nothing.
      return { ...t, resume: { ...t.resume, tries: triesAfter(event.payload.by, t.resume.tries, t.limited?.until ?? null) }, markedDone: false };
    case "auto-resume":
      return { ...t, resume: { ...t.resume, auto: event.payload.on } };
    case "session-started":
      // The agent runs again, so what stopped it before is no longer news.
      return { ...t, agentSessionId: event.payload.sessionId, note: null };
    case "turn-started":
      return { ...t, status: live(t, "running"), note: null, pendingApprovals: [], markedDone: false, limited: null, turnAt: event.ts };
    case "approval-request":
      return {
        ...t,
        status: live(t, "awaiting-approval"),
        note: event.payload.kind === "command" ? `Wants to run ${event.payload.title}` : `Wants to ${lowerFirst(event.payload.title)}`,
        pendingApprovals: [...t.pendingApprovals.filter((id) => id !== event.payload.requestId), event.payload.requestId],
      };
    case "approval-decision": {
      // The agent can ask several things at once; the thread waits until every one is answered.
      const pendingApprovals = t.pendingApprovals.filter((id) => id !== event.payload.requestId);
      return pendingApprovals.length
        ? { ...t, note: `${count(pendingApprovals.length, "approval")} waiting`, pendingApprovals }
        : { ...t, status: live(t, "running"), note: null, pendingApprovals };
    }
    case "usage":
      return { ...t, usage: event.payload.usage };
    case "turn-complete":
      return {
        ...t,
        status: live(t, "idle"),
        pendingApprovals: [],
        note: event.payload.status === "failed" ? (event.payload.error ?? "The turn failed") : null,
        // Without a turn of its own the agent could not even start, which another try would not change.
        limited: event.payload.status === "failed" ? limitAfter(event.payload.limit, event.ts, event.payload.turnId === null ? 0 : t.resume.tries, t.resume.reset) : null,
        resume: { ...t.resume, reset: resetAfter(event.payload.limit, event.ts, t.resume.reset) },
      };
    case "error":
      return { ...t, note: event.payload.message, markedDone: false };
    case "merged":
      return { ...t, merged: { commit: event.payload.commit, into: event.payload.into, at: event.ts, tip: event.payload.tip } };
    default:
      // Steps (commands, file changes) live in the log, not the snapshot.
      return t;
  }
}

/** What the limit stopped is over, or no longer matters. */
const OVER: Pick<Thread, "limited" | "resume"> = { limited: null, resume: { auto: null, tries: 0 } };

/** The agent got something done, so going on worked. */
const gotOn = (t: Thread): Thread => ({ ...t, workedAt: t.turnAt, resume: { ...t.resume, tries: 0, reset: undefined } });

/** The start of a message, on one line. */
function start(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > SAID_LIMIT ? `${line.slice(0, SAID_LIMIT)}…` : line;
}
const SAID_LIMIT = 300;

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/** Agent activity moves a thread between idle, running and waiting, but never out of the archive. */
function live(thread: Thread, status: ThreadStatus): ThreadStatus {
  return thread.status === "archived" ? "archived" : status;
}

export function replay(events: readonly ThreadEvent[]): Thread | null {
  let thread: Thread | null = null;
  for (const e of events) thread = applyEvent(thread, e);
  return thread;
}

/** A turn is under way: the agent is working, or waiting for an approval. */
export function hasTurnInProgress(t: Pick<Thread, "status">): boolean {
  return t.status === "running" || t.status === "awaiting-approval";
}
