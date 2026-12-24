import { type AppState, count, type DiffStats, type Thread } from "@agent-coordinator/core";
import { unwrapped } from "./command";

/** A thread that stopped cleanly with changes nobody has merged yet. */
export function readyToReview(t: Thread, stats: DiffStats | undefined): boolean {
  return t.status === "idle" && !t.merged && !t.note && !!stats;
}

/** Threads the user has to act on here: answer an approval, or review. */
export function needsYou(app: AppState): { approve: Thread[]; review: Thread[] } {
  return {
    approve: app.threads.filter((t) => t.status === "awaiting-approval" && !app.elsewhere.includes(t.id)),
    review: app.threads.filter((t) => readyToReview(t, app.stats[t.id])),
  };
}

/** Where a thread stands, in a few words. The same words everywhere a thread is listed. */
export function standing(t: Thread, stats: DiffStats | undefined, elsewhere: boolean, activity: string | null): string {
  if (t.discarded) return "Discarded";
  if (t.status === "archived") {
    if (t.keptReason) return "Archived, worktree kept";
    return t.merged ? `Merged into ${t.merged.into}` : "Archived";
  }
  if (elsewhere) return "Running in another window";
  if (t.status === "running") return activity ? unwrapped(activity) : "Working";
  if (t.note) return unwrapped(t.note);
  if (t.status === "awaiting-approval") return "Needs your approval";
  if (t.merged) return `Merged into ${t.merged.into}`;
  return stats ? `${count(stats.files, "file")} to review` : "No changes yet";
}
