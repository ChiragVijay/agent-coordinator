import { describe, expect, it } from "vitest";
import { badgeOf, type ChatEvent, DEFAULT_SETTINGS, isDealtWith, type MergeFailure, type Thread, unseenAnswers, type Want, wantOf } from "../src/index";

const event = (type: ChatEvent["type"], payload: unknown = {}) => ({ v: 1, ts: "2026-01-01T00:00:00.000Z", type, payload }) as ChatEvent;
const asked = event("user-message", { text: "What next?" });
const seen = event("seen");
const news = (...ids: string[]) => event("threads-finished", { threads: ids.map((id) => ({ id, name: id, status: "completed" })) });
const said = event("agent-message", { itemId: "1", text: "Done.", suggestions: [], memory: [] });
const end = (status = "completed") => event("turn-complete", { status, error: null });
const started = (by: string) => event("suggestion-done", { suggestionId: "s", outcome: "taken", threadId: "t", by });

describe("the coordinator's answers that nobody has seen", () => {
  it("count once each when they are finished, however much was said on the way", () => {
    expect(unseenAnswers([asked, said], true)).toEqual([]);
    expect(unseenAnswers([asked, said, said, end()], true)).toEqual([[]]);
    expect(unseenAnswers([asked, said, end(), news("a", "b"), said, end()], true)).toEqual([[], ["a", "b"]]);
  });

  it("are seen with the conversation in front of the user, or before they send the next message", () => {
    expect(unseenAnswers([asked, end(), seen], true)).toEqual([]);
    expect(unseenAnswers([asked, end(), news("a"), end(), asked], true)).toEqual([]);
    // Seen half-way: the end came after they had left.
    expect(unseenAnswers([asked, said, seen, end()], true)).toEqual([[]]);
  });

  it("include one that failed, not one that was stopped", () => {
    expect(unseenAnswers([asked, end("failed")], true)).toEqual([[]]);
    expect(unseenAnswers([asked, end("interrupted")], true)).toEqual([]);
  });

  it("counts one that a limit stopped only when it waits for the user", () => {
    const ts = new Date().toISOString();
    const out = { v: 1, ts, type: "turn-complete", payload: { status: "failed", error: "limit", limit: { resetsAt: new Date(Date.now() + 60_000).toISOString() } } } as ChatEvent;
    expect(unseenAnswers([asked, out], true)).toEqual([]);
    expect(unseenAnswers([asked, out], false)).toEqual([[]]);
    expect(unseenAnswers([asked, out, seen], false)).toEqual([]);
    const resumed = { v: 1, ts, type: "resumed", payload: { by: "app" } } as ChatEvent;
    expect(unseenAnswers([asked, out, resumed, said, end()], true)).toEqual([[]]);
  });

  it("leave out news after which the coordinator went on by itself", () => {
    expect(unseenAnswers([news("a"), said, started("coordinator"), end()], true)).toEqual([]);
    expect(unseenAnswers([news("a"), said, started("coordinator"), end(), news("t"), said, end()], true)).toEqual([["t"]]);
    expect(unseenAnswers([asked, said, started("coordinator"), end()], true)).toEqual([[]]);
  });
});

describe("the number on the icon", () => {
  const wants = (...of: [string, Want][]) => new Map(of);

  it("adds up the tasks that need the user and the new answers, and says so", () => {
    expect(badgeOf(wants(), [])).toBeNull();
    expect(badgeOf(wants(["a", "Needs approval"]), [])).toEqual({ value: 1, tooltip: "1 task waiting for your approval" });
    expect(badgeOf(wants(), [[], ["gone"]])).toEqual({ value: 2, tooltip: "2 new messages from the coordinator" });
    expect(badgeOf(wants(["a", "Ready to review"], ["b", "Stopped"], ["c", "Ready to review"], ["d", "Merge failed"], ["e", "Needs approval"]), [[]])).toEqual({
      value: 6,
      tooltip: "1 task waiting for your approval, 1 task with a failed merge, 1 task stopped, 2 tasks ready to review, 1 new message from the coordinator",
    });
  });

  it("counts a finished task and the coordinator's news of it as one", () => {
    const review = wants(["a", "Ready to review"]);
    expect(badgeOf(review, [["a"]])).toEqual({ value: 1, tooltip: "1 task ready to review" });
    // It also tells of a task that left nothing to review.
    expect(badgeOf(review, [["a", "b"]])?.value).toBe(2);
    // It left nothing to review, so the news is all there is.
    expect(badgeOf(wants(), [["a"]])?.value).toBe(1);
  });

  it("goes down when the user deals with the task, wherever they read about it", () => {
    expect(badgeOf(wants(), [["a"]], new Set(["a"]))).toBeNull();
    expect(badgeOf(wants(), [["a", "b"]], new Set(["a"]))?.value).toBe(1);
    expect(badgeOf(wants(), [[]], new Set(["a"]))?.value).toBe(1);
    const t = { status: "idle", merged: null, markedDone: false, queued: null } as Thread;
    const merged = { commit: "c", into: "main", at: "", tip: "" };
    expect(isDealtWith(t)).toBe(false);
    for (const over of [{ merged }, { markedDone: true }, { status: "archived" }, { status: "running" }] as Partial<Thread>[]) expect(isDealtWith({ ...t, ...over })).toBe(true);
  });
});

describe("what a thread wants from the user", () => {
  it("asks for no review of a task whose first message was taken back", () => {
    const t = { id: "t", status: "idle", merged: null, queued: null, note: null, takenBack: true, agentSessionId: null } as Thread;
    const now = { elsewhere: [], merging: [], mergeFailed: {}, stats: { t: { files: 1, added: 1, removed: 0 } }, settings: DEFAULT_SETTINGS, threads: [] };
    expect(wantOf(now, t)).toBeNull();
    expect(wantOf(now, { ...t, agentSessionId: "s" })).toBe("Ready to review");
  });

  const t = (over: Partial<Thread> = {}) => ({ id: "t", status: "idle", queued: null, merged: null, note: null, markedDone: false, setup: null, ...over }) as Thread;
  const stats = { t: { files: 1, added: 1, removed: 0 } };
  const failure: MergeFailure = { ok: false, message: "Conflict", output: null, conflicts: [] };
  const now = { threads: [] as Thread[], stats: {}, merging: [], mergeFailed: {}, elsewhere: [], settings: DEFAULT_SETTINGS };

  it("is the most pressing thing, until they have dealt with it", () => {
    expect(wantOf(now, t())).toBeNull();
    expect(wantOf({ ...now, stats }, t())).toBe("Ready to review");
    expect(wantOf({ ...now, stats }, t({ note: "The turn failed" }))).toBe("Stopped");
    expect(wantOf({ ...now, stats, mergeFailed: { t: failure } }, t({ note: "The turn failed" }))).toBe("Merge failed");
    expect(wantOf(now, t({ status: "awaiting-approval" }))).toBe("Needs approval");
    expect(wantOf({ ...now, stats }, t({ markedDone: true }))).toBeNull();
    expect(wantOf({ ...now, stats }, t({ status: "running" }))).toBeNull();
    expect(wantOf({ ...now, stats }, t({ status: "archived" }))).toBeNull();
  });

  it("is nothing while a paused one goes on by itself, and their word once it does not", () => {
    const soon = new Date(Date.now() + 60_000).toISOString();
    const paused = (until: string | null, auto: boolean | null = null) => t({ note: "You've hit your usage limit.", limited: { at: "", until, why: "plan" as const }, resume: { auto, tries: 0 } });
    expect(wantOf({ ...now, stats }, paused(soon))).toBeNull();
    expect(wantOf(now, paused(soon, false))).toBe("Stopped");
    expect(wantOf(now, paused(null))).toBe("Stopped");
    const off = { ...now, settings: { ...DEFAULT_SETTINGS, autoResume: false } };
    expect([wantOf(off, paused(soon)), wantOf(off, paused(soon, true))]).toEqual(["Stopped", null]);
  });

  it("is their word on a queued one, once what it builds on was archived or discarded", () => {
    const docs = t({ queued: { text: "go", by: "coordinator", after: "fix" } });
    const fix = (over: Partial<Thread>) => ({ ...now, threads: [docs, t({ id: "fix", place: "auto", ...over })] });
    expect(wantOf(fix({}), docs)).toBeNull();
    expect(wantOf(fix({ status: "archived" }), docs)).toBe("Can't start");
    expect(wantOf(fix({ status: "archived", discarded: true }), docs)).toBe("Can't start");
    expect(wantOf(fix({ status: "archived", merged: { commit: "c", into: "main", at: "", tip: "" } }), docs)).toBeNull();
    expect(wantOf({ ...fix({ status: "archived" }), merging: ["t"] }, docs)).toBeNull();
    expect(wantOf(fix({ status: "archived" }), { ...docs, status: "archived" })).toBeNull();
    expect(badgeOf(new Map([["t", "Can't start"]]), [])).toEqual({ value: 1, tooltip: "1 task unable to start" });
  });

  it("is nothing while it is being merged, or another window runs it", () => {
    expect(wantOf({ ...now, stats, merging: ["t"] }, t())).toBeNull();
    expect(wantOf({ ...now, elsewhere: ["t"] }, t({ status: "awaiting-approval" }))).toBeNull();
  });
});
