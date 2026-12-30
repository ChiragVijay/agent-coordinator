import { type ChatEvent, isAsk, startsTurn } from "./chat";
import { count } from "./ids";
import { chatLimit, resumesAt } from "./limits";
import type { AppState } from "./protocol";
import { cannotStart, notStarted, setupWaits } from "./queue";
import type { Thread } from "./schema";

/**
 * What a thread wants from the user. The most pressing comes first: an agent that waits, then a
 * merge the user may think went through.
 */
export const WANTS = ["Needs approval", "Merge failed", "Stopped", "Can't start", "Ready to review"] as const;
export type Want = (typeof WANTS)[number];

/** What a thread wants from the user here, or null when it can go on, or rest, without them. */
export function wantOf(app: Pick<AppState, "elsewhere" | "merging" | "mergeFailed" | "stats" | "settings" | "threads">, t: Thread): Want | null {
  if (app.elsewhere.includes(t.id) || app.merging.includes(t.id)) return null;
  if (t.status === "awaiting-approval") return "Needs approval";
  if (t.status !== "idle" || t.merged || t.markedDone) return null;
  if (t.queued && !setupWaits(t)) return cannotStart(t, app.threads) ? "Can't start" : null;
  if (app.mergeFailed[t.id]) return "Merge failed";
  // One that goes on by itself once the plan resets needs nobody.
  if (t.limited) return resumesAt(t, app.settings.autoResume) ? null : "Stopped";
  if (t.note) return "Stopped";
  // What a setup left behind in the copy of one that no agent has worked on is nothing to review.
  return app.stats[t.id] && !notStarted(t) ? "Ready to review" : null;
}

/**
 * The coordinator's answers that the user has not seen yet: for each, the finished threads it is
 * about, or none when the user had asked. Whoever sends a message has seen what came before it.
 * `auto` is the setting: one that a limit stopped and that goes on by itself is not there yet.
 */
export function unseenAnswers(events: readonly ChatEvent[], auto: boolean): string[][] {
  let unseen: string[][] = [];
  let about: string[] = [];
  let wentOn = false;
  /** Going on after a limit, with nothing to show for it yet. */
  let resumed = false;
  /** The last turn ended there, and the user has not seen that. */
  let stopped = false;
  for (const e of events) {
    if (startsTurn(e)) stopped = false;
    if (e.type === "agent-message" || isAsk(e)) resumed = false;
    if (e.type === "seen") {
      unseen = [];
      stopped = false;
    } else if (e.type === "user-message") {
      unseen = [];
      about = [];
      wentOn = false;
    } else if (e.type === "threads-finished") {
      about = e.payload.threads.map((t) => t.id);
      wentOn = false;
    }
    else if (e.type === "resumed") {
      wentOn = false;
      resumed = true;
    }
    // After news it went on by itself, so there is nothing to come back for yet.
    else if (e.type === "suggestion-done" && e.payload.by === "coordinator") wentOn = about.length > 0;
    else if (e.type === "turn-complete" && e.payload.status === "failed" && (e.payload.limit || resumed)) stopped = true;
    else if (e.type === "turn-complete" && e.payload.status !== "interrupted" && !wentOn) unseen.push(about);
  }
  if (stopped && !chatLimit(events, auto)?.resumesAt) unseen.push(about);
  return unseen;
}

/** The user has dealt with how a finished thread ended: they closed it, or it is on to the next thing. */
export const isDealtWith = (t: Thread): boolean => t.status !== "idle" || t.merged !== null || t.markedDone || t.queued !== null;

/** The number on the sidebar's icon, and what it is made of. */
export interface Badge {
  value: number;
  tooltip: string;
}

const COUNTED: Record<Want, string> = {
  "Needs approval": "waiting for your approval",
  "Merge failed": "with a failed merge",
  Stopped: "stopped",
  "Can't start": "unable to start",
  "Ready to review": "ready to review",
};

/**
 * Each thread that wants something counts once, and so does each answer the user has not seen. One
 * that only tells of threads that are counted already, or that they have `dealtWith` since, adds
 * nothing. Null when nothing is left.
 */
export function badgeOf(wants: ReadonlyMap<string, Want>, unseen: readonly string[][], dealtWith: ReadonlySet<string> = new Set()): Badge | null {
  const messages = unseen.filter((about) => !about.length || about.some((id) => !wants.has(id) && !dealtWith.has(id))).length;
  const value = wants.size + messages;
  if (!value) return null;
  const parts = WANTS.flatMap((want) => {
    const n = [...wants.values()].filter((w) => w === want).length;
    return n ? [`${count(n, "task")} ${COUNTED[want]}`] : [];
  });
  if (messages) parts.push(`${count(messages, "new message")} from the coordinator`);
  return { value, tooltip: parts.join(", ") };
}
