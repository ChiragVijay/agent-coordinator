/** How much of the agent's plan is used. Browser-safe. */
import { z } from "zod";

/** One of the plan's limits, such as what can be used in 5 hours or in a week. */
export const UsageWindow = z.object({
  /** As the user reads it: "5-hour limit". */
  name: z.string(),
  usedPercent: z.number().min(0).max(100),
  resetsAt: z.string().nullable(),
});
export type UsageWindow = z.infer<typeof UsageWindow>;

export const UsageReport = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("plan"),
    /** "Plus", when the agent says. */
    plan: z.string().nullable(),
    windows: z.array(UsageWindow),
    /** What was bought on top of the plan: a balance, or "Unlimited". Null when there is none. */
    credits: z.string().nullable(),
  }),
  /** An API key, or a model provider of the user's own: no plan, and so nothing that resets. */
  z.object({ state: z.literal("none") }),
  z.object({ state: z.literal("failed"), message: z.string() }),
]);
export type UsageReport = z.infer<typeof UsageReport>;
export type PlanUsage = Extract<UsageReport, { state: "plan" }>;

/** A new period has begun since this was read, so what was used in the old one no longer counts. */
export const isOver = (w: UsageWindow, now = Date.now()): boolean => w.resetsAt !== null && Date.parse(w.resetsAt) <= now;
