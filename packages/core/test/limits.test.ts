import { describe, expect, it } from "vitest";
import { chatLimit, hasReset, modelBack, RESET_GRACE_MS, resumesAt, retryAt, STALE_MS } from "../src/limits";
import { applyEvent } from "../src/reduce";
import type { ChatEvent } from "../src/chat";
import type { Thread, ThreadEvent } from "../src/schema";

const T0 = Date.UTC(2026, 0, 1, 12);
const iso = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();

describe("when to try again after a limit", () => {
  it("is the reset, when that is still to come", () => {
    expect(retryAt({ resetsAt: iso(90) }, iso(0), 0)).toBe(iso(90));
  });

  it("is for the user to say without one", () => {
    expect(retryAt({ resetsAt: null }, iso(0), 0)).toBeNull();
    expect(retryAt({ resetsAt: iso(-1) }, iso(0), 0)).toBeNull();
  });

  it("comes a little later each time it is refused right after a reset, and then ends", () => {
    expect([1, 2, 3, 4].map((tries) => retryAt({ resetsAt: iso(-1) }, iso(0), tries))).toEqual([iso(2), iso(5), iso(15), null]);
    // A later reset is waited for as well, but not without end when nothing ever comes of it.
    expect([1, 4, 5].map((tries) => retryAt({ resetsAt: iso(60) }, iso(0), tries))).toEqual([iso(60), iso(60), null]);
  });

  it("leaves a moment for clocks that differ", () => {
    expect(hasReset(iso(0), T0 + RESET_GRACE_MS - 1)).toBe(false);
    expect(hasReset(iso(0), T0 + RESET_GRACE_MS)).toBe(true);
  });
});

describe("a thread that a limit stopped", () => {
  const start = { id: "t", status: "idle", merged: null, markedDone: false, setup: null, limited: null, resume: { auto: null, tries: 0 }, queued: null, pendingApprovals: [] } as unknown as Thread;
  const run = (from: Thread, ...events: [number, ThreadEvent["type"], object?][]) =>
    events.reduce((t, [m, type, payload = {}]) => applyEvent(t, { v: 1, ts: iso(m), threadId: "t", type, payload } as ThreadEvent)!, from);
  const ranOut = (resetsAt: string | null) => ({ turnId: "u", status: "failed", error: "limit", limit: { resetsAt } });
  const paused = run(start, [0, "turn-started"], [1, "turn-complete", ranOut(iso(60))]);

  it("goes on at the reset, unless the user or the setting says otherwise", () => {
    expect(paused.limited).toEqual({ at: iso(1), until: iso(60), why: "plan" });
    expect(resumesAt(paused, true, T0)).toBe(iso(60));
    expect(resumesAt(paused, false, T0)).toBeNull();
    expect(resumesAt(run(paused, [2, "auto-resume", { on: true }]), false, T0)).toBe(iso(60));
    expect(resumesAt(run(paused, [2, "auto-resume", { on: false }]), true, T0)).toBeNull();
  });

  it("does not once it is archived, merged or marked as done", () => {
    for (const over of [{ status: "archived" }, { merged: { commit: "c", into: "main", at: "", tip: "" } }, { markedDone: true }, { setup: "failed" }] as Partial<Thread>[]) {
      expect(resumesAt({ ...paused, ...over }, true, T0)).toBeNull();
    }
  });

  it("still does after a weekend with VS Code closed, but not after weeks", () => {
    expect(resumesAt(paused, true, T0 + 60 * 60_000 + STALE_MS)).toBe(iso(60));
    expect(resumesAt(paused, true, T0 + 61 * 60_000 + STALE_MS)).toBeNull();
  });

  it("is not paused any more once the user writes to it, or it works again", () => {
    const wrote = run(paused, [2, "auto-resume", { on: false }], [3, "user-message", { text: "go", by: "user" }]);
    expect([wrote.limited, wrote.resume]).toEqual([null, { auto: null, tries: 0 }]);
    expect(run(paused, [61, "resumed", { by: "app" }]).limited).not.toBeNull();
    expect(run(paused, [61, "resumed", { by: "app" }], [61, "turn-started"]).limited).toBeNull();
  });

  it("counts the times that nothing came of going on", () => {
    const again = run(paused, [61, "resumed", { by: "app" }], [61, "turn-started"], [61, "turn-complete", ranOut(null)]);
    expect([again.limited?.until, again.resume.tries]).toEqual([iso(63), 1]);
    const worked = run(paused, [61, "resumed", { by: "app" }], [61, "turn-started"], [62, "agent-message", { itemId: "1", text: "On it" }], [70, "turn-complete", ranOut(iso(400))]);
    expect([worked.limited?.until, worked.resume.tries]).toEqual([iso(400), 0]);
  });

  it("is still tried again after the user could not wait, as they chose for it", () => {
    const again = run(paused, [2, "auto-resume", { on: true }], [61, "resumed", { by: "app" }], [61, "turn-started"], [61, "turn-complete", ranOut(null)]);
    const clicked = run(again, [62, "resumed", { by: "user" }], [62, "turn-started"], [62, "turn-complete", ranOut(null)]);
    expect([clicked.limited?.until, clicked.resume]).toEqual([iso(64), { auto: true, tries: 1 }]);
    // Before the reset, a refusal that names no time leaves the one that is known, as no network does.
    expect(run(paused, [2, "resumed", { by: "user" }], [2, "turn-started"], [2, "turn-complete", ranOut(null)]).limited?.until).toBe(iso(60));
    expect(run(paused, [2, "resumed", { by: "user" }], [2, "turn-started"], [2, "turn-complete", { turnId: "u", status: "failed", error: "offline" }]).limited).toEqual({ at: iso(2), until: iso(60), why: "error" });
    // With no time to go by, it stays with the user.
    const key = run(start, [0, "turn-started"], [1, "turn-complete", ranOut(null)]);
    expect(run(key, [2, "resumed", { by: "user" }], [2, "turn-started"], [2, "turn-complete", ranOut(null)]).limited?.until).toBeNull();
  });

  it("is tried again when going on fails for another reason, such as no network yet, but not without end", () => {
    const failed = { turnId: "u", status: "failed", error: "stream disconnected" };
    let t = paused;
    const waits = [61, 70, 80, 100].map((m) => (t = run(t, [m, "resumed", { by: "app" }], [m, "turn-started"], [m, "turn-complete", failed])).limited?.until ?? null);
    expect(waits).toEqual([iso(63), iso(75), iso(95), null]);
    // It worked before it failed, or it never went on after a limit: that is an error like any other.
    expect(run(paused, [61, "resumed", { by: "app" }], [61, "turn-started"], [62, "agent-message", { itemId: "1", text: "Hi" }], [63, "turn-complete", failed]).limited).toBeNull();
    expect(run(start, [0, "turn-started"], [1, "turn-complete", failed]).limited).toBeNull();
  });

  it("does not go on by itself when it is restored from the archive, or marked as not done after all", () => {
    expect(run(paused, [2, "status-changed", { status: "archived" }], [3, "status-changed", { status: "idle" }]).limited).toBeNull();
    expect(run(paused, [2, "marked-done", { done: true }], [3, "marked-done", { done: false }]).limited).toBeNull();
  });
});

describe("a model with a limit of its own", () => {
  const t = (id: string, model: string | null, limited: Thread["limited"] = null) => ({ id, limited, model: model ? { model, effort: null } : null }) as Thread;
  const usual = { model: "big", effort: null };

  it("holds back only what would use it", () => {
    const out = t("a", "small", { at: iso(0), until: iso(60), why: "model", model: "small" });
    expect(modelBack(t("b", "small"), [out], usual, T0)).toBe(iso(60));
    expect(modelBack(t("b", null), [out], usual, T0)).toBeNull();
    expect(modelBack(t("b", null), [out], { model: "small", effort: null }, T0)).toBe(iso(60));
    // The user gave the task that stopped another model: that one has not run out.
    const moved = t("a", "big", out.limited);
    expect([modelBack(t("b", "big"), [moved], usual, T0), modelBack(t("b", "small"), [moved], usual, T0)]).toEqual([null, iso(60)]);
    expect(modelBack(t("b", "small"), [out], usual, T0 + 61 * 60_000)).toBeNull();
  });
});

describe("the coordinator's turn that a limit stopped", () => {
  const ev = (m: number, type: ChatEvent["type"], payload: object = {}) => ({ v: 1, ts: iso(m), type, payload }) as ChatEvent;
  const ranOut = (m: number, resetsAt: string | null) => ev(m, "turn-complete", { status: "failed", error: "limit", limit: { resetsAt } });
  const asked = [ev(0, "user-message", { text: "hi" }), ranOut(1, iso(60))];

  it("goes on at the reset, until something else is asked", () => {
    expect(chatLimit(asked, true, T0)).toMatchObject({ until: iso(60), resumesAt: iso(60) });
    expect(chatLimit(asked, false, T0)).toMatchObject({ until: iso(60), resumesAt: null });
    expect(chatLimit([...asked, ev(2, "auto-resume", { on: false })], true, T0)?.resumesAt).toBeNull();
    expect(chatLimit([...asked, ev(2, "auto-resume", { on: true })], false, T0)?.resumesAt).toBe(iso(60));
    expect(chatLimit([...asked, ev(2, "user-message", { text: "again" })], true, T0)).toBeNull();
    expect(chatLimit([...asked, ev(2, "restarted")], true, T0)).toBeNull();
    expect(chatLimit([ev(0, "user-message"), ev(1, "turn-complete", { status: "failed", error: "x" })], true, T0)).toBeNull();
  });

  it("is tried a little later when it is refused right after the reset", () => {
    const refused = [...asked, ev(61, "resumed", { by: "app" }), ranOut(61, null)];
    expect(chatLimit(refused, true, T0)?.until).toBe(iso(63));
    expect(chatLimit([...asked, ev(61, "resumed", { by: "user" }), ranOut(61, null)], true, T0)?.until).toBe(iso(63));
    expect(chatLimit([...asked, ev(2, "resumed", { by: "user" }), ranOut(2, null)], true, T0)?.until).toBe(iso(60));
    // Signed in again, or online again, a moment later.
    expect(chatLimit([...asked, ev(61, "resumed", { by: "app" }), ev(61, "turn-complete", { status: "failed", error: "offline" })], true, T0)).toMatchObject({ until: iso(63), why: "error" });
  });
});
