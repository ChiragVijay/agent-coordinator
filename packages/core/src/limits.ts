/**
 * What happens when the agent's plan runs out: a thread that stopped on it is paused, and goes on
 * by itself once the plan resets. Browser-safe, so the views and the host agree on when that is.
 */
import { type ChatEvent, isAsk } from "./chat";
import { layered, type ModelChoice } from "./models";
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

/** How often a thread has gone on without getting anything done, now that it does so again. */
export function triesAfter(by: "app" | "user", tries: number, until: string | null): number {
  // The user's word is not one of the tries, but it does not end them either.
  return by === "app" ? tries + 1 : until ? Math.max(1, tries) : 0;
}

/** The reset that a failure at `at` leaves to wait for: the one it names, or else the last one that was named, if that is still to come. */
export const resetAfter = (limit: PlanLimit | null | undefined, at: string, known: string | undefined): string | undefined =>
  [limit?.resetsAt, known].find((r) => r && Date.parse(r) > Date.parse(at)) ?? undefined;

/**
 * What a turn that failed at `at` waits for. Null when that is nothing: it was no limit. Going on
 * after a limit can also fail because the computer just woke up and is not online yet, so that is
 * tried again too. `known` is the last reset that was named before.
 */
export function limitAfter(limit: PlanLimit | null | undefined, at: string, tries: number, known?: string): Thread["limited"] {
  if (!limit && !tries) return null;
  const until = retryAt({ resetsAt: resetAfter(limit, at, known) ?? null }, at, tries);
  if (!limit) return until ? { at, until, why: "error" } : null;
  return limit.model === undefined ? { at, until, why: "plan" } : { at, until, why: "model", model: limit.model };
}

/** When there is more of the model that a queued thread would use, if that ran out for another thread. `usual` is the model in the settings. */
export function modelBack(t: Thread, threads: readonly Thread[], usual: ModelChoice, now = Date.now()): string | null {
  const { model } = layered(usual, t.model);
  const until = threads.flatMap((x) => (x.id !== t.id && x.limited?.why === "model" && x.limited.until && (x.limited.model ?? null) === model ? [x.limited.until] : []));
  return until.filter((u) => !hasReset(u, now)).sort().at(-1) ?? null;
}

/** The coordinator's last turn ended because the plan ran out, and nothing was asked since. */
export interface ChatLimit extends NonNullable<Thread["limited"]> {
  /** When it answers by itself, or null when that waits for the user. */
  resumesAt: string | null;
}

export function chatLimit(events: readonly ChatEvent[], auto: boolean, now = Date.now()): ChatLimit | null {
  let limited: Thread["limited"] = null;
  let tries = 0;
  let known: string | undefined;
  let own: boolean | null = null;
  for (const e of events.slice(Math.max(0, events.findLastIndex(isAsk)))) {
    if (e.type === "agent-message") {
      tries = 0;
      known = undefined;
    }
    else if (e.type === "auto-resume") own = e.payload.on;
    else if (e.type === "restarted") limited = null;
    else if (e.type === "resumed") {
      tries = triesAfter(e.payload.by, tries, limited?.until ?? null);
      limited = null;
    } else if (e.type === "turn-complete") {
      limited = e.payload.status === "failed" ? limitAfter(e.payload.limit, e.ts, tries, known) : null;
      known = resetAfter(e.payload.limit, e.ts, known);
    }
  }
  return limited && { ...limited, resumesAt: limited.until && (own ?? auto) && !isStale(limited.until, now) ? limited.until : null };
}
