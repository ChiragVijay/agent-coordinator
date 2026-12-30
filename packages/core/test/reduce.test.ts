import { describe, expect, it } from "vitest";
import { replay } from "../src/reduce";
import type { Thread, ThreadEvent } from "../src/schema";

const thread: Thread = {
  id: "t",
  name: "T",
  agent: "codex",
  status: "idle",
  place: "auto",
  queued: null,
  askedBy: "user",
  said: null,
  worktreePath: "/w/t",
  branch: "ac/t",
  baseBranch: "main", setup: null,
  agentSessionId: null,
  keptReason: null,
  discarded: false,
  usage: null,
  pendingApprovals: [],
  limited: null,
  resume: { auto: null, tries: 0 },
  note: null,
  model: null,
  markedDone: false,
  merged: null,
  createdAt: "0",
  updatedAt: "0",
};

let n = 0;
const ev = (e: Omit<ThreadEvent, "v" | "ts" | "threadId">) => ({ ...e, v: 1, ts: String(++n), threadId: "t" }) as ThreadEvent;

const tokens = { input: 10, cachedInput: 2, output: 5, reasoningOutput: 1, total: 15 };

describe("agent events in the snapshot", () => {
  it("keeps waiting until every open approval is answered", () => {
    const ask = (requestId: string) =>
      ev({ type: "approval-request", payload: { requestId, kind: "command", title: requestId, cwd: null, reason: null } });
    const events = [
      ev({ type: "thread-created", payload: thread }),
      ev({ type: "turn-started", payload: { turnId: "u1" } }),
      ask("pnpm test"),
      ask("pnpm lint"),
      ev({ type: "approval-decision", payload: { requestId: "pnpm test", decision: "allow" } }),
    ];
    expect(replay(events)).toMatchObject({ status: "awaiting-approval", pendingApprovals: ["pnpm lint"], note: "1 approval waiting" });
    events.push(ev({ type: "approval-decision", payload: { requestId: "pnpm lint", decision: "deny" } }));
    expect(replay(events)).toMatchObject({ status: "running", pendingApprovals: [], note: null });
    events.push(ask("rm -rf build"), ev({ type: "turn-complete", payload: { turnId: "u1", status: "interrupted", error: null } }));
    expect(replay(events)).toMatchObject({ status: "idle", pendingApprovals: [] });
  });

  it("stays done until something happens in it", () => {
    const settled = [ev({ type: "thread-created", payload: thread }), ev({ type: "marked-done", payload: { done: true } })];
    expect(replay(settled)?.markedDone).toBe(true);
    expect(replay([...settled, ev({ type: "thread-renamed", payload: { name: "New" } }), ev({ type: "status-changed", payload: { status: "archived" } })])?.markedDone).toBe(true);
    for (const e of [
      ev({ type: "marked-done", payload: { done: false } }),
      ev({ type: "user-message", payload: { text: "go on", by: "user" } }),
      ev({ type: "queued", payload: { text: "go on", by: "user", after: null } }),
      ev({ type: "turn-started", payload: { turnId: "u" } }),
      ev({ type: "error", payload: { message: "Gone", detail: null } }),
    ]) {
      expect(replay([...settled, e])?.markedDone, e.type).toBe(false);
    }
  });

  it("moves the thread through a turn with an approval", () => {
    const events = [
      ev({ type: "thread-created", payload: thread }),
      ev({ type: "user-message", payload: { text: "go", by: "coordinator" } }),
      ev({ type: "session-started", payload: { sessionId: "thr_1", resumed: false } }),
      ev({ type: "turn-started", payload: { turnId: "u1" } }),
    ];
    expect(replay(events)).toMatchObject({ status: "running", agentSessionId: "thr_1" });

    events.push(
      ev({ type: "approval-request", payload: { requestId: "r1", kind: "command", title: "pnpm test", cwd: null, reason: null } }),
    );
    expect(replay(events)).toMatchObject({ status: "awaiting-approval", note: "Wants to run pnpm test" });
    const edit = ev({
      type: "approval-request",
      payload: { requestId: "r2", kind: "file-change", title: "Edit /etc/hosts outside the worktree", cwd: null, reason: null },
    });
    expect(replay([...events, edit])?.note).toBe("Wants to edit /etc/hosts outside the worktree");

    events.push(ev({ type: "approval-decision", payload: { requestId: "r1", decision: "allow" } }));
    expect(replay(events)).toMatchObject({ status: "running", note: null });

    const usage = { lastTurn: tokens, total: tokens, contextTokens: 15, contextWindow: 200 };
    events.push(
      ev({ type: "usage", payload: { turnId: "u1", usage } }),
      ev({ type: "turn-complete", payload: { turnId: "u1", status: "completed", error: null } }),
    );
    expect(replay(events)).toMatchObject({ status: "idle", usage, note: null });
  });

  it("notes a failed turn and never pulls a thread out of the archive", () => {
    const events = [
      ev({ type: "thread-created", payload: thread }),
      ev({ type: "turn-started", payload: { turnId: "u1" } }),
      ev({ type: "turn-complete", payload: { turnId: "u1", status: "failed", error: "Codex stopped (exit 1)." } }),
    ];
    expect(replay(events)).toMatchObject({ status: "idle", note: "Codex stopped (exit 1)." });
    events.push(ev({ type: "status-changed", payload: { status: "archived" } }), ev({ type: "turn-started", payload: { turnId: "u2" } }));
    expect(replay(events)?.status).toBe("archived");
  });

  it("records a merge", () => {
    const merged = replay([
      ev({ type: "thread-created", payload: thread }),
      ev({ type: "merged", payload: { commit: "c1", into: "main", strategy: "squash", files: 2, tip: "b1" } }),
    ]);
    expect(merged?.merged).toMatchObject({ commit: "c1", into: "main", tip: "b1" });
  });
});
