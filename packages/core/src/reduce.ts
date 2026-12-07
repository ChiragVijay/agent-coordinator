import type { Thread, ThreadEvent } from "./schema";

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
    case "status-changed":
      return {
        ...t,
        status: event.payload.status,
        keptReason: event.payload.status === "archived" ? t.keptReason : null,
      };
    case "worktree-removed":
      return {
        ...t,
        worktreePath: null,
        keptReason: null,
        branch: event.payload.branchDeleted ? null : t.branch,
        discarded: t.discarded || event.payload.discarded,
      };
    case "worktree-kept":
      return { ...t, keptReason: event.payload.reason };
    case "worktree-restored":
      return { ...t, worktreePath: event.payload.worktreePath, keptReason: null };
    default:
      // Agent events (M2+) do not change the snapshot yet.
      return thread;
  }
}

export function replay(events: readonly ThreadEvent[]): Thread | null {
  let thread: Thread | null = null;
  for (const e of events) thread = applyEvent(thread, e);
  return thread;
}
