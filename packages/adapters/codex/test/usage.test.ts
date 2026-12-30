import { describe, expect, it } from "vitest";
import type { UsageReport } from "@agent-coordinator/core";
import { type CodexRateLimits, planLimit, updateUsage } from "../src/usage";

const NOW = new Date(2026, 0, 1, 14, 30);
const sec = (minutes: number) => Math.round(NOW.getTime() / 1000) + minutes * 60;
const iso = (minutes: number) => new Date(sec(minutes) * 1000).toISOString();
const window = (usedPercent: number, windowDurationMins: number | null, minutes: number | null) => ({ usedPercent, windowDurationMins, resetsAt: minutes === null ? null : sec(minutes) });
const until = (limits: CodexRateLimits | null, message: string | null = null) => planLimit("usageLimitExceeded", message, limits, "big", NOW);

describe("until when the plan has run out", () => {
  it("is when the last of the limits that are used up resets", () => {
    expect(until({ primary: window(100, 300, 60), secondary: window(40, 10080, 5000) })).toEqual({ resetsAt: iso(60) });
    expect(until({ primary: window(100, 300, 60), secondary: window(100, 10080, 5000) })).toEqual({ resetsAt: iso(5000) });
    // One that has reset by now is not what stopped it.
    expect(until({ primary: window(100, 300, -5), secondary: window(100, 10080, 5000) })).toEqual({ resetsAt: iso(5000) });
    expect(until({ primary: window(100, 300, null) })).toEqual({ resetsAt: null });
    expect(until({ primary: window(20, 300, 60), individualLimit: { limit: "50", remainingPercent: 0, resetsAt: sec(900) } })).toEqual({ resetsAt: iso(900) });
  });

  it("is what Codex says in words, when the limits do not tell", () => {
    const at = (...parts: [number, number, number, number, number]) => ({ resetsAt: new Date(...parts).toISOString() });
    expect(until(null, "You’ve hit your usage limit. Try again at 3:37 PM.")).toEqual(at(2026, 0, 1, 15, 38));
    expect(until({ primary: window(97, 300, 60) }, "Upgrade to Pro (https://chatgpt.com/explore/pro) or try again at Jan 3rd, 2026 12:05 AM.")).toEqual(at(2026, 0, 3, 0, 6));
    // In the past, too far off, or not a time at all.
    for (const words of ["Try again at 2:10 PM.", "or try again at Jan 3rd, 2036 12:05 AM.", "or try again later."]) expect(until(null, words)).toEqual({ resetsAt: null });
  });

  it("is that of the limit Codex names, when another is only nearly used up", () => {
    const limits = { primary: window(100, 300, 67), secondary: window(100, 10080, 5000) };
    expect(until(limits, "You’ve hit your usage limit. Try again at 3:37 PM.")).toEqual({ resetsAt: iso(67) });
  });

  it("is told apart when only one model has run out", () => {
    expect(until({ limitId: "codex_other", primary: window(100, 10080, 67) }, "You’ve hit your usage limit for GPT-X. Switch to another model now, or try again at 3:37 PM.")).toEqual({ resetsAt: iso(67), model: "big" });
  });

  it("is nothing for other errors, and not known when a key has run out", () => {
    for (const code of ["rateLimitExceeded", "serverOverloaded", { httpConnectionFailed: { httpStatusCode: 429 } }, null, undefined]) expect(planLimit(code, "x", { primary: window(100, 300, 60) }, "big", NOW)).toBeNull();
    expect(planLimit("organizationSpendLimitExceeded", "Your API organization has reached its spend limit.", null, "big", NOW)).toEqual({ resetsAt: null });
  });
});

describe("what a session hears about the plan", () => {
  const in5h = Math.round(Date.now() / 1000) + 5 * 3600;
  const limits = (usedPercent: number, resetsAt = in5h): CodexRateLimits => ({ limitId: "codex", planType: "pro", primary: { usedPercent, windowDurationMins: 299, resetsAt }, secondary: null });
  const known = updateUsage(null, { ...limits(10), secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: in5h * 1 + 86_400 }, credits: { hasCredits: true, unlimited: false, balance: "12" } });

  it("adds to what was known", () => {
    expect(known).toMatchObject({ plan: "Pro", credits: "12", windows: [{ name: "5-hour limit", usedPercent: 10 }, { name: "Weekly limit", usedPercent: 60 }] });
    expect(updateUsage(known, limits(35))).toMatchObject({ credits: "12", windows: [{ name: "5-hour limit", usedPercent: 35 }, { name: "Weekly limit", usedPercent: 60 }] });
  });

  it("leaves it alone when nothing is new, or it is about a model's own limit or an older period", () => {
    const same: UsageReport | null = updateUsage(known, limits(10));
    expect(same).toBe(known);
    expect(updateUsage(known, { ...limits(99), limitId: "codex_other" })).toBe(known);
    expect(updateUsage(known, limits(99, in5h - 5 * 3600))).toBe(known);
    expect(updateUsage(known, { limitId: "codex", primary: null, secondary: null })).toBe(known);
  });
});
