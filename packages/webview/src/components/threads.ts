import { type AppState, count, type DiffStats, type Thread } from "@agent-coordinator/core";
import type { Mark } from "./Ring";
import { unwrapped } from "./command";

/** What a thread wants from the user. The most pressing comes first. */
const WANTS = ["Needs approval", "Stopped", "Ready to review"] as const;
export type Want = (typeof WANTS)[number];

/** What a thread wants from the user here, or null when it can go on, or rest, without them. */
export function wants(app: AppState, t: Thread): Want | null {
  if (app.elsewhere.includes(t.id)) return null;
  if (t.status === "awaiting-approval") return "Needs approval";
  if (t.status !== "idle" || t.merged) return null;
  if (t.note) return "Stopped";
  return app.stats[t.id] ? "Ready to review" : null;
}

/** The threads that wait for the user, the most pressing first. */
export function needsYou(app: AppState): { thread: Thread; want: Want }[] {
  return app.threads
    .flatMap((thread) => {
      const want = wants(app, thread);
      return want ? [{ thread, want }] : [];
    })
    .sort((a, b) => WANTS.indexOf(a.want) - WANTS.indexOf(b.want));
}

export function markOf(app: AppState, t: Thread): Mark {
  if (t.status === "archived") return "archived";
  if (wants(app, t)) return "needs-you";
  return t.status === "idle" ? "idle" : "running";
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
  if (t.status === "awaiting-approval") return "Needs approval";
  if (t.merged) return `Merged into ${t.merged.into}`;
  return stats ? `${count(stats.files, "file")} to review` : "No changes yet";
}
