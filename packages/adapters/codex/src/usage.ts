/** Reads how much of the ChatGPT plan is used, and when more comes, from what Codex says about it. */
import { messageOf, type PlanLimit, type PlanUsage, type UsageReport, type UsageWindow } from "@agent-coordinator/core";
import type { JsonRpcConnection } from "./rpc";

interface CodexWindow {
  usedPercent: number;
  windowDurationMins?: number | null;
  resetsAt?: number | null;
}

/** Codex's `RateLimitSnapshot`, as far as it is used here. */
export interface CodexRateLimits {
  limitId?: string | null;
  primary?: CodexWindow | null;
  secondary?: CodexWindow | null;
  /** What a workspace lets this user spend. */
  individualLimit?: { limit?: string; remainingPercent: number; resetsAt?: number | null } | null;
  credits?: { hasCredits: boolean; unlimited: boolean; balance: string | null } | null;
  planType?: string | null;
}

const HOUR = 60;
const DAY = 24 * HOUR;
/** No plan has a longer period, so a reset later than this is not one. */
const FAR_OFF_MS = 45 * DAY * 60_000;

/** Codex's codes for "there is nothing left to spend". A plan resets; the others wait for someone to change something. */
const RAN_OUT: ReadonlySet<unknown> = new Set([
  "usageLimitExceeded",
  "apiKeySpendLimitExceeded",
  "projectSpendLimitExceeded",
  "organizationSpendLimitExceeded",
  "gatewaySpendLimitExceeded",
]);

function time(seconds: number | null | undefined): string | null {
  if (typeof seconds !== "number" || !(seconds > 0) || seconds * 1000 > Date.now() + FAR_OFF_MS) return null;
  return new Date(seconds * 1000).toISOString();
}

/** "5-hour limit". Codex may report 299 minutes for 5 hours, so it is rounded. */
function nameOf(minutes: number | null | undefined, usual: string): string {
  if (!minutes || minutes <= 0) return usual;
  const days = Math.round(minutes / DAY);
  if (days >= 28 && days <= 31) return "Monthly limit";
  if (days === 7) return "Weekly limit";
  if (days === 1) return "Daily limit";
  if (days > 1) return `${days}-day limit`;
  return minutes >= HOUR ? `${Math.round(minutes / HOUR)}-hour limit` : `${Math.round(minutes)}-minute limit`;
}

const percent = (n: number): number => Math.min(100, Math.max(0, n));

function windowsOf(limits: CodexRateLimits): UsageWindow[] {
  const out: UsageWindow[] = [];
  for (const [w, usual] of [[limits.primary, "Current limit"], [limits.secondary, "Weekly limit"]] as const) {
    if (w && Number.isFinite(w.usedPercent)) out.push({ name: nameOf(w.windowDurationMins, usual), usedPercent: percent(w.usedPercent), resetsAt: time(w.resetsAt) });
  }
  const own = limits.individualLimit;
  if (own && own.limit !== "unlimited" && Number.isFinite(own.remainingPercent)) {
    out.push({ name: "Workspace limit", usedPercent: percent(100 - own.remainingPercent), resetsAt: time(own.resetsAt) });
  }
  return out;
}

const PLANS: Record<string, string> = { free: "Free", go: "Go", plus: "Plus", pro: "Pro", prolite: "Pro Lite", promax: "Pro Max", team: "Team", business: "Business", enterprise: "Enterprise", edu: "Edu" };

function creditsOf(credits: CodexRateLimits["credits"]): string | null {
  if (!credits?.hasCredits) return null;
  return credits.unlimited ? "Unlimited" : credits.balance;
}

function planUsage(limits: CodexRateLimits): PlanUsage {
  return {
    state: "plan",
    plan: PLANS[(limits.planType ?? "").replace(/_/g, "").toLowerCase()] ?? null,
    windows: windowsOf(limits),
    credits: creditsOf(limits.credits),
  };
}

/** Asks Codex. It asks ChatGPT in turn, so this can take a moment. */
export async function readUsage(rpc: JsonRpcConnection, timeoutMs: number): Promise<UsageReport> {
  try {
    const { account } = await rpc.request<{ account: { type: string } | null }>("account/read", {}, timeoutMs);
    if (account?.type !== "chatgpt") return { state: "none" };
    const r = await rpc.request<{ rateLimits: CodexRateLimits; rateLimitsByLimitId?: Record<string, CodexRateLimits | undefined> | null }>(
      "account/rateLimits/read",
      { excludeResetCreditDetails: true },
      timeoutMs,
    );
    return planUsage(r.rateLimitsByLimitId?.codex ?? r.rateLimits);
  } catch (err) {
    return { state: "failed", message: messageOf(err) };
  }
}

/** True for the plan itself. Some models have a limit of their own, which Codex reports in the same way. */
const isPlan = (limits: CodexRateLimits): boolean => !limits.limitId || limits.limitId === "codex";

/**
 * What a running session just heard, on top of what was known, which comes back as it is when
 * nothing is new. Codex leaves out what did not come along, and a session that was quiet for long
 * can repeat an older period.
 */
export function updateUsage(known: UsageReport | null, limits: CodexRateLimits): UsageReport | null {
  if (!isPlan(limits)) return known;
  const now = planUsage(limits);
  if (known?.state !== "plan") return now.windows.length ? now : known;
  const older = (w: UsageWindow) => {
    const before = known.windows.find((k) => k.name === w.name);
    return !!before?.resetsAt && !!w.resetsAt && Date.parse(w.resetsAt) < Date.parse(before.resetsAt) - 60_000;
  };
  if (!now.windows.length || now.windows.some(older)) return known;
  const kept = known.windows.filter((k) => !now.windows.some((w) => w.name === k.name));
  const next: PlanUsage = { ...now, windows: [...now.windows, ...kept], plan: now.plan ?? known.plan, credits: limits.credits ? now.credits : known.credits };
  return JSON.stringify(next) === JSON.stringify(known) ? known : next;
}

/** Why a turn on `model` failed, when that is because the plan ran out. Null for any other error. */
export function planLimit(code: unknown, message: string | null, limits: CodexRateLimits | null, model: string | null, now = new Date()): PlanLimit | null {
  if (!RAN_OUT.has(code)) return null;
  const said = message ? timeIn(message, now) : null;
  const used = limits ? windowsOf(limits).filter((w) => w.usedPercent >= 100 && !(w.resetsAt && Date.parse(w.resetsAt) <= now.getTime())) : [];
  // A limit that is nearly used up is rounded to 100 percent as well, so Codex's word on which one it is comes first.
  const named = said && used.find((w) => w.resetsAt && Math.abs(Date.parse(w.resetsAt) - Date.parse(said)) < 2 * 60_000);
  // More than one can be used up, and then all of them have to reset.
  const last = used.some((w) => !w.resetsAt) ? null : (used.map((w) => w.resetsAt!).sort().at(-1) ?? null);
  // Its words for a model with a limit of its own. The plan itself can have plenty left.
  const own = !!message && /usage limit for .+ switch to another model/i.test(message);
  return { resetsAt: (named && named.resetsAt) || last || said, ...(own && { model }) };
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * The time at the end of Codex's own words ("try again at 3:37 PM.", or "at Jan 2nd, 2027 3:37 PM."
 * on another day), which it writes in this computer's time zone and without the seconds.
 */
function timeIn(message: string, now: Date): string | null {
  const m = /try again at (?:([a-z]{3}) (\d{1,2})[a-z]{2}, (\d{4}) )?(\d{1,2}):(\d{2}) ([ap])m\b/i.exec(message);
  if (!m) return null;
  const [, month, day, year, hour, minute, half] = m;
  const at = month ? new Date(Number(year), MONTHS.indexOf(month.toLowerCase()), Number(day)) : new Date(now.getFullYear(), now.getMonth(), now.getDate());
  // The next minute is the first that is surely past it.
  at.setHours((Number(hour) % 12) + (half!.toLowerCase() === "p" ? 12 : 0), Number(minute) + 1);
  const ms = at.getTime();
  return ms > now.getTime() && ms < now.getTime() + FAR_OFF_MS ? at.toISOString() : null;
}
