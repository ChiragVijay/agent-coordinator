/**
 * What happens when the agent's plan runs out: a thread that stopped on it is paused, and goes on
 * by itself once the plan resets. Browser-safe, so the views and the host agree on when that is.
 */
import { type ChatEvent, startsTurn } from "./chat";
import { setupWaits } from "./queue";
import type { PlanLimit, Thread } from "./schema";

/** Clocks differ a little, and a turn that starts a moment too early is refused again. */
export const RESET_GRACE_MS = 15_000;
/** Refused again with no later reset named: how many minutes to wait after the first time, the second, and so on. */
const RETRY_MINUTES = [2, 5, 15];
/** After this many turns in a row that got nothing done, the thread waits for the user, whatever reset is named. */
const MAX_TRIES = 5;
/** A thread whose reset passed longer ago than this, with VS Code closed, waits for the user: they may have moved on. */
export const STALE_MS = 3 * 24 * 60 * 60_000;

/**
 * When a thread that was stopped at `at` can go on: at the reset, if that is still to come. Without
 * one there is nothing to wait for, unless it was refused right after a reset (`tries`): then a
 * little later. Null when only the user can tell.
 */
export function retryAt(limit: PlanLimit, at: string, tries: number): string | null {
  if (tries >= MAX_TRIES) return null;
  const now = Date.parse(at);
  if (limit.resetsAt && Date.parse(limit.resetsAt) > now) return limit.resetsAt;
  const minutes = RETRY_MINUTES[tries - 1];
  return minutes ? new Date(now + minutes * 60_000).toISOString() : null;
}

/** The time is there. */
export const hasReset = (until: string, now = Date.now()): boolean => now >= Date.parse(until) + RESET_GRACE_MS;
/** The time was there so long ago that going on would come as a surprise. */
const isStale = (until: string, now: number): boolean => now - Date.parse(until) > STALE_MS;

/** When a paused thread goes on by itself. Null when it is not paused, or waits for the user. `auto` is the setting. */
export function resumesAt(t: Thread, auto: boolean, now = Date.now()): string | null {
  const until = t.limited?.until;
  if (!until || t.status !== "idle" || t.merged || t.markedDone || setupWaits(t)) return null;
  return (t.resume.auto ?? auto) && !isStale(until, now) ? until : null;
}

/** The coordinator's last turn ended because the plan ran out, and nothing was asked since. */
export interface ChatLimit {
  until: string | null;
  /** When it answers by itself, or null when that waits for the user. */
  resumesAt: string | null;
}

export function chatLimit(events: readonly ChatEvent[], auto: boolean, now = Date.now()): ChatLimit | null {
  const end = events.findLastIndex((e) => startsTurn(e) || e.type === "turn-complete" || e.type === "restarted");
  const last = events[end];
  if (last?.type !== "turn-complete" || !last.payload.limit) return null;
  let tries = 0;
  let own: boolean | null = null;
  // Back to what was asked, or to the last thing the coordinator got done.
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "auto-resume") own ??= e.payload.on;
    if (e.type === "agent-message" || e.type === "user-message" || e.type === "threads-finished") break;
    if (e.type === "resumed") {
      if (e.payload.by === "user") break;
      tries++;
    }
  }
  const until = retryAt(last.payload.limit, last.ts, tries);
  return { until, resumesAt: until && (own ?? auto) && !isStale(until, now) ? until : null };
}
