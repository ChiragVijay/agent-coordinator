import { useShallow } from "zustand/react/shallow";
import { type AppState, count, type Thread } from "@agent-coordinator/core";
import { useStore } from "../store";
import type { Mark } from "./Ring";
import { unwrapped } from "./command";

/** What says where threads stand: the host's state, and the agents that are starting, whose turn has not begun yet. */
export interface Now {
  app: AppState;
  starting: readonly string[];
}

export function useNow(): Now {
  const app = useStore((s) => s.app)!;
  const starting = useStore(useShallow((s) => (s.app?.threads ?? []).flatMap((t) => (t.status === "idle" && s.live[t.id]?.activity ? [t.id] : []))));
  return { app, starting };
}

/**
 * What a thread wants from the user. The most pressing comes first: an agent that waits, then a
 * merge the user may think went through.
 */
const WANTS = ["Needs approval", "Merge failed", "Stopped", "Ready to review"] as const;
export type Want = (typeof WANTS)[number];

/** Its agent is starting, or it is being merged: at work, though the thread itself is idle. */
const busy = ({ app, starting }: Now, t: Thread): boolean => starting.includes(t.id) || app.merging.includes(t.id);

/** What a thread wants from the user here, or null when it can go on, or rest, without them. */
export function wants(now: Now, t: Thread): Want | null {
  if (now.app.elsewhere.includes(t.id) || busy(now, t)) return null;
  if (t.status === "awaiting-approval") return "Needs approval";
  if (t.status !== "idle" || t.merged) return null;
  if (now.app.mergeFailed[t.id]) return "Merge failed";
  if (t.note) return "Stopped";
  return now.app.stats[t.id] ? "Ready to review" : null;
}

/** The threads that wait for the user, the most pressing first. */
export function needsYou(now: Now): { thread: Thread; want: Want }[] {
  return now.app.threads
    .flatMap((thread) => {
      const want = wants(now, thread);
      return want ? [{ thread, want }] : [];
    })
    .sort((a, b) => WANTS.indexOf(a.want) - WANTS.indexOf(b.want));
}

export function markOf(now: Now, t: Thread): Mark {
  if (t.status === "archived") return "archived";
  const want = wants(now, t);
  if (want) return want === "Stopped" || want === "Merge failed" ? want : "needs-you";
  return t.status === "idle" && !busy(now, t) ? "idle" : "running";
}

/** Where a thread stands, in a few words. The same words everywhere a thread is listed. */
export function standing(now: Now, t: Thread, activity: string | null): string {
  const { app } = now;
  if (t.status === "archived") {
    // Merged is what matters most about it, whatever became of its copy.
    const end = t.merged ? `Merged into ${t.merged.into}` : t.discarded ? "Discarded" : "Archived";
    return t.keptReason ? `${end}, copy kept` : end;
  }
  if (app.merging.includes(t.id)) return `Merging into ${t.baseBranch}`;
  if (app.elsewhere.includes(t.id)) return "Running in another window";
  if (activity && t.status !== "awaiting-approval") return unwrapped(activity);
  if (t.status === "running") return "Working";
  if (wants(now, t) === "Merge failed") return "Merge failed";
  if (t.note) return unwrapped(t.note);
  if (t.status === "awaiting-approval") return "Needs approval";
  if (t.merged) return `Merged into ${t.merged.into}`;
  const stats = app.stats[t.id];
  return stats ? `${count(stats.files, "file")} to review` : "No changes yet";
}
