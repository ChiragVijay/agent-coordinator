import { useShallow } from "zustand/react/shallow";
import { type AppState, count, hasCopy, hasReset, modelBack, notStarted, resumesAt, startsWithSetup, type Thread, waitsFor, type Want, wantOf, WANTS } from "@agent-coordinator/core";
import { useStore } from "../store";
import type { Mark } from "./Ring";
import { unwrapped } from "./command";
import { at } from "./usage";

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

/** Its agent is starting, or it is being merged: at work, though the thread itself is idle. */
const busy = ({ app, starting }: Now, t: Thread): boolean => starting.includes(t.id) || app.merging.includes(t.id);

/** Its copy is being set up in this window. */
export const settingUp = (now: Now, t: Thread): boolean => startsWithSetup(t) && now.starting.includes(t.id);

/** What a thread wants from the user here, or null when it can go on, or rest, without them. */
export const wants = (now: Now, t: Thread): Want | null => (busy(now, t) ? null : wantOf(now.app, t));

/** The threads that wait for the user, the most pressing first. */
export function needsYou(now: Now): { thread: Thread; want: Want }[] {
  return now.app.threads
    .flatMap((thread) => {
      const want = wants(now, thread);
      return want ? [{ thread, want }] : [];
    })
    .sort((a, b) => WANTS.indexOf(a.want) - WANTS.indexOf(b.want));
}

/** When a thread that the plan's limit stopped goes on by itself, or null when it does not. */
export const goesOnAt = ({ app }: Now, t: Thread): string | null => resumesAt(t, app.settings.autoResume);

export function markOf(now: Now, t: Thread): Mark {
  if (t.status === "archived") return "archived";
  const want = wants(now, t);
  if (want) return want === "Stopped" || want === "Merge failed" ? want : "needs-you";
  if (t.status !== "idle" || busy(now, t)) return "running";
  if (goesOnAt(now, t)) return "paused";
  return t.queued ? "queued" : notStarted(t) ? "not-started" : "done";
}

/** How a thread's card on Home names its state. */
export function cardState(now: Now, t: Thread): string {
  const want = wants(now, t);
  if (want) return want;
  if (t.merged) return "Merged";
  const mark = markOf(now, t);
  return mark === "running" ? "Working" : mark === "paused" ? "Paused" : mark === "queued" ? "Queued" : mark === "not-started" ? "Not started" : mark === "archived" ? "Archived" : "Done";
}

/** What a queued thread waits for, as a whole sentence. */
export function waiting({ app }: Now, t: Thread): string {
  const wait = waitsFor(t, app.threads);
  if (!wait && app.hold) return app.hold.until ? `Starts ${at(app.hold.until)}, when your Codex plan resets` : "Waits, as Codex's usage limit is reached";
  const back = !wait && modelBack(t, app.threads, app.settings.taskModel);
  if (back) return `Starts ${at(back)}, when its model's usage limit resets`;
  if (!wait) return "Starts when another task is done";
  const { name, discarded } = wait.for;
  // What became of it comes first, as a narrow sidebar cuts off the end.
  const never = discarded ? `You discarded ${name}` : `You archived ${name} before it was ${hasCopy(wait.for) ? "merged" : "done"}`;
  return { never, merged: `Starts when you merge ${name}`, done: `Starts when ${name} is done`, folder: `Starts when ${name} is out of your folder` }[wait.until];
}

/** An archived thread that can go on. A merge can delete the branch, and then there is nothing left to bring back. */
export const restorable = (t: Thread): boolean => !t.discarded && (!hasCopy(t) || t.branch !== null || !t.merged);

/** Where a thread works, when that is not its own copy. */
export const placeOf = (t: Thread): string | null => (hasCopy(t) ? null : t.place === "folder" ? "In your folder" : "Read-only");

/** The start of an agent's report, without its Markdown. */
const plain = (text: string) => text.replace(/[*`]+|^#+\s+|^[-*]\s+/g, "").trim();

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
  if (t.status === "running") return placeOf(t) ?? "Working";
  if (wants(now, t) === "Merge failed") return "Merge failed";
  const goesOn = goesOnAt(now, t);
  if (goesOn) return hasReset(goesOn) ? "Goes on when another task is done" : `Goes on ${at(goesOn)}`;
  if (t.limited && t.status === "idle" && !t.merged) return t.limited.why === "error" ? "Could not go on" : t.limited.why === "model" ? "Its model's usage limit is reached" : t.limited.until ? "Your Codex plan ran out" : "Codex's usage limit is reached";
  if (t.note) return unwrapped(t.note);
  if (t.status === "awaiting-approval") return "Needs approval";
  if (t.queued) return waiting(now, t);
  if (t.merged) return `Merged into ${t.merged.into}`;
  const stats = app.stats[t.id];
  if (stats && !notStarted(t)) return `${count(stats.files, "file")} ${t.markedDone ? "not merged" : "to review"}`;
  return (t.said && plain(t.said)) || (hasCopy(t) ? "No changes yet" : placeOf(t)!);
}
