import { describe, expect, it } from "vitest";
import { chatLimit, hasReset, RESET_GRACE_MS, resumesAt, retryAt, STALE_MS } from "../src/limits";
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
    expect(paused.limited).toEqual({ at: iso(1), until: iso(60) });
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
    expect(run(again, [64, "resumed", { by: "user" }]).resume.tries).toBe(0);
  });
});

describe("the coordinator's turn that a limit stopped", () => {
  const ev = (m: number, type: ChatEvent["type"], payload: object = {}) => ({ v: 1, ts: iso(m), type, payload }) as ChatEvent;
  const ranOut = (m: number, resetsAt: string | null) => ev(m, "turn-complete", { status: "failed", error: "limit", limit: { resetsAt } });
  const asked = [ev(0, "user-message", { text: "hi" }), ranOut(1, iso(60))];

  it("goes on at the reset, until something else is asked", () => {
    expect(chatLimit(asked, true, T0)).toEqual({ until: iso(60), resumesAt: iso(60) });
    expect(chatLimit(asked, false, T0)).toEqual({ until: iso(60), resumesAt: null });
    expect(chatLimit([...asked, ev(2, "auto-resume", { on: false })], true, T0)?.resumesAt).toBeNull();
    expect(chatLimit([...asked, ev(2, "auto-resume", { on: true })], false, T0)?.resumesAt).toBe(iso(60));
    expect(chatLimit([...asked, ev(2, "user-message", { text: "again" })], true, T0)).toBeNull();
    expect(chatLimit([...asked, ev(2, "restarted")], true, T0)).toBeNull();
    expect(chatLimit([ev(0, "user-message"), ev(1, "turn-complete", { status: "failed", error: "x" })], true, T0)).toBeNull();
  });

  it("is tried a little later when it is refused right after the reset", () => {
    const refused = [...asked, ev(61, "resumed", { by: "app" }), ranOut(61, null)];
    expect(chatLimit(refused, true, T0)?.until).toBe(iso(63));
    expect(chatLimit([...asked, ev(61, "resumed", { by: "user" }), ranOut(61, null)], true, T0)?.until).toBeNull();
  });
});
