import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ThreadEvent } from "@agent-coordinator/core";
import { AgentRunner, openWorkspace, TurnLeases } from "@agent-coordinator/core/node";
import { CodexAdapter } from "../src/index";
import { fakeCodex, tempDir } from "./helpers";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

async function setup() {
  const repo = path.join(tempDir("ac-repo-"), "app");
  git(path.dirname(repo), "init", "-q", "-b", "main", repo);
  git(repo, "config", "user.email", "test@example.invalid");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(path.join(repo, "README.md"), "# app\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  const worktrees = tempDir("ac-trees-");
  const root = tempDir("ac-store-");
  const ws = await openWorkspace({ root, mode: "extension", name: "app", repoRoot: repo, worktreeRoot: worktrees });
  const threads = ws.threads!;
  const bin = fakeCodex();
  const stored: ThreadEvent[] = [];
  const finished: [string, string][] = [];
  const waiters: { id: string; test: (t: ReturnType<typeof threads.get>) => boolean; resolve: () => void }[] = [];
  const runner = new AgentRunner(
    threads,
    (agent) => (agent === "codex" ? new CodexAdapter({ override: () => bin, clientVersion: "test" }) : null),
    {
      changed: (id, events) => {
        stored.push(...events);
        for (const w of waiters.slice()) if (w.id === id && w.test(threads.get(id))) w.resolve();
      },
      delta: () => undefined,
      activity: () => undefined,
      finished: (id, status) => void finished.push([id, status]),
      failed: (_id, err) => {
        throw err;
      },
    },
  );
  const until = (id: string, test: (t: ReturnType<typeof threads.get>) => boolean) =>
    test(threads.get(id)) ? Promise.resolve() : new Promise<void>((resolve) => waiters.push({ id, test, resolve }));
  return { repo, root, threads, runner, stored, finished, until };
}

describe("a Codex thread end to end", () => {
  it("edits in its worktree, asks before a command, and merges into main", async () => {
    const { repo, threads, runner, stored, until } = await setup();
    try {
      const t = await threads.create({ name: "Add feature", agent: "codex" });
      await runner.send(t.id, "write feature.txt");
      await until(t.id, (x) => x.status === "idle" && x.usage !== null);
      expect(existsSync(path.join(t.worktreePath!, "feature.txt"))).toBe(true);
      expect(existsSync(path.join(repo, "feature.txt"))).toBe(false);
      expect(threads.get(t.id).agentSessionId).toBe("thr_new");

      await runner.send(t.id, "now run the tests");
      await until(t.id, (x) => x.status === "awaiting-approval");
      const ask = stored.find((e) => e.type === "approval-request");
      expect(threads.get(t.id).note).toBe("Wants to run node -e ok");
      if (ask?.type !== "approval-request") throw new Error("no approval request");
      await runner.respond(t.id, ask.payload.requestId, "allow");
      await until(t.id, (x) => x.status === "idle");
      expect(stored.map((e) => e.type)).toEqual([
        "user-message",
        "session-started",
        "turn-started",
        "file-change",
        "agent-message",
        "usage",
        "turn-complete",
        "user-message",
        "turn-started",
        "approval-request",
        "approval-decision",
        "tool-call",
        "agent-message",
        "usage",
        "turn-complete",
      ]);

      const { result } = await threads.merge(t.id, {
        strategy: "squash",
        message: "Add feature",
        removeWorktree: true,
        deleteBranch: true,
        archive: true,
      });
      expect(result.ok).toBe(true);
      expect(existsSync(path.join(repo, "feature.txt"))).toBe(true);
      expect(git(repo, "log", "-1", "--format=%s").trim()).toBe("Add feature");
    } finally {
      await runner.dispose();
    }
  });

  it("refuses a second message while the first turn is under way", async () => {
    const { threads, runner, until } = await setup();
    try {
      const t = await threads.create({ name: "Busy", agent: "codex" });
      await runner.send(t.id, "please wait");
      // Straight after the agent accepted the first message, before its turn reaches the log.
      await expect(runner.send(t.id, "and another thing")).rejects.toThrow(/still working/);
      await until(t.id, (x) => x.status === "running");
      await runner.interrupt(t.id);
      await until(t.id, (x) => x.status === "idle");
      await runner.send(t.id, "hello");
      await until(t.id, (x) => x.status === "idle" && x.note === null);
    } finally {
      await runner.dispose();
    }
  });

  it("holds the thread through a turn the agent starts by itself, and stops it", async () => {
    const { root, threads, runner, stored, until } = await setup();
    try {
      const t = await threads.create({ name: "Goal", agent: "codex" });
      const other = new TurnLeases(path.join(root, "live"), { window: "other-window" });
      await runner.send(t.id, "work toward the goal");
      await until(t.id, (x) => x.status === "running" && stored.filter((e) => e.type === "turn-started").length === 2);
      expect(runner.isBusy(t.id)).toBe(true);
      expect(await other.acquire(t.id)).not.toBeNull();
      await runner.interrupt(t.id);
      await until(t.id, (x) => x.status === "idle");
      await expect.poll(() => runner.isBusy(t.id)).toBe(false);
      expect(await other.acquire(t.id)).toBeNull();
    } finally {
      await runner.dispose();
    }
  });

  it("stops a thread whose agent is still starting", async () => {
    const { threads, runner, stored } = await setup();
    try {
      const t = await threads.create({ name: "Early stop", agent: "codex" });
      const starting = vi.spyOn(CodexAdapter.prototype, "start");
      const sent = runner.send(t.id, "please wait");
      await vi.waitFor(() => expect(starting).toHaveBeenCalled(), { interval: 1, timeout: 15_000 });
      await runner.interrupt(t.id);
      await sent;
      starting.mockRestore();
      expect(stored.map((e) => e.type)).toEqual(["user-message", "turn-complete"]);
      expect(threads.get(t.id)).toMatchObject({ status: "idle", note: null });
      expect(runner.isBusy(t.id)).toBe(false);
      expect(runner.hasSessions()).toBe(false);
    } finally {
      await runner.dispose();
    }
  });

  it("settles a turn when its agent is stopped in the middle of it", async () => {
    const { threads, runner, stored, until } = await setup();
    try {
      const t = await threads.create({ name: "Stopped", agent: "codex" });
      await runner.send(t.id, "please wait");
      await until(t.id, (x) => x.status === "running");
      await runner.stop(t.id, "The project was reloaded.");
      expect(threads.get(t.id)).toMatchObject({ status: "idle" });
      expect(stored.at(-1)).toMatchObject({
        type: "turn-complete",
        payload: { status: "interrupted", error: "The project was reloaded." },
      });
      expect(runner.isBusy(t.id)).toBe(false);
    } finally {
      await runner.dispose();
    }
  });

  it("picks the agent's session back up after it stops", async () => {
    const { threads, runner, stored, until } = await setup();
    try {
      const t = await threads.create({ name: "Crashy", agent: "codex" });
      await runner.send(t.id, "crash please");
      await until(t.id, (x) => x.status === "idle" && x.note !== null);
      expect(threads.get(t.id).note).toMatch(/^Codex stopped \(exit 3\)/);
      const err = stored.find((e) => e.type === "error");
      expect(err?.type === "error" && err.payload.detail).toBe("fatal: fake crash");

      await runner.restart(t.id);
      // It is back, so the task does not say that it stopped any more.
      expect(threads.get(t.id)).toMatchObject({ status: "idle", note: null });
      expect(stored.findLast((e) => e.type === "session-started")?.payload).toMatchObject({ sessionId: "thr_new", resumed: true });
      await runner.send(t.id, "hello again");
      await until(t.id, (x) => x.status === "idle" && x.note === null && stored.filter((e) => e.type === "turn-complete").length === 2);
      expect(stored.filter((e) => e.type === "session-started" && !e.payload.resumed)).toHaveLength(1);
    } finally {
      await runner.dispose();
    }
  });

  it("recreates a cleaned-up worktree before the next turn", async () => {
    const { threads, runner, until } = await setup();
    try {
      const t = await threads.create({ name: "Cleaned", agent: "codex" });
      await threads.removeWorktree(t.id, "cleanup");
      expect(threads.get(t.id).worktreePath).toBeNull();
      await runner.send(t.id, "hello");
      await until(t.id, (x) => x.status === "idle" && x.usage !== null);
      expect(existsSync(threads.get(t.id).worktreePath!)).toBe(true);
    } finally {
      await runner.dispose();
    }
  });

  it("leaves a thread alone while another VS Code window runs its turn", async () => {
    const { root, threads, runner, until } = await setup();
    try {
      const t = await threads.create({ name: "Two windows", agent: "codex" });
      const other = new TurnLeases(path.join(root, "live"), { window: "other-window" });
      expect(await other.acquire(t.id)).toBeNull();

      await expect(runner.send(t.id, "hello")).rejects.toThrow(/another VS Code window/);
      await expect(runner.interrupt(t.id)).rejects.toThrow(/Stop it there/);
      await expect(runner.respond(t.id, "req-1", "allow")).rejects.toThrow(/Answer it there/);
      const { records } = await threads.events(t.id);
      expect(records.map((e) => e.type)).toEqual(["thread-created"]);
      expect(runner.isBusy(t.id)).toBe(false);

      // Once that window is done, this one can run the next turn, and holds it while it runs.
      await other.release(t.id);
      await runner.send(t.id, "wait for me");
      // Its start reaches the log a moment later. Until then the thread still shows as idle from before.
      await until(t.id, (x) => x.status === "running");
      expect(await other.elsewhere(t.id)).toMatchObject({ pid: process.pid });
      expect(await other.acquire(t.id)).not.toBeNull();
      await runner.interrupt(t.id);
      await until(t.id, (x) => x.status === "idle");
      await expect.poll(() => other.elsewhere(t.id)).toBeNull();
    } finally {
      await runner.dispose();
    }
  });

  it("starts a fresh agent after another window ran a turn on the thread", async () => {
    const { root, repo, threads, runner, until } = await setup();
    try {
      const starts = vi.spyOn(CodexAdapter.prototype, "start");
      const t = await threads.create({ name: "Shared turn", agent: "codex" });
      await runner.send(t.id, "hello");
      await until(t.id, (x) => x.status === "idle" && x.usage !== null);

      // Another window on the same project runs a turn of its own.
      const ws = await openWorkspace({ root, mode: "extension", name: "app", repoRoot: repo, window: "window-b" });
      const other = ws.threads!;
      await other.leases.acquire(t.id);
      await other.record(t.id, [
        { type: "turn-started", payload: { turnId: "elsewhere" } },
        { type: "agent-message", payload: { itemId: "b1", text: "From the other window" } },
        { type: "turn-complete", payload: { turnId: "elsewhere", status: "completed", error: null } },
      ]);
      await other.leases.release(t.id);

      await runner.send(t.id, "hello again");
      await until(t.id, (x) => x.status === "idle" && x.note === null);
      const { records } = await threads.events(t.id);
      // This window picked up the other turn and started a new agent process for its next one.
      expect(records.some((e) => e.type === "agent-message" && e.payload.text === "From the other window")).toBe(true);
      expect(starts).toHaveBeenCalledTimes(2);
      starts.mockRestore();
    } finally {
      await runner.dispose();
    }
  });

  it("records an error when the agent cannot start", async () => {
    const { threads, until } = await setup();
    const missing = new AgentRunner(threads, () => new CodexAdapter({ override: () => "/no/such/codex", clientVersion: "test" }), {
      changed: () => undefined,
      delta: () => undefined,
      activity: () => undefined,
      failed: () => undefined,
    });
    const t = await threads.create({ name: "No codex", agent: "codex" });
    await missing.send(t.id, "hello");
    await until(t.id, (x) => x.note !== null);
    expect(threads.get(t.id)).toMatchObject({ status: "idle", note: expect.stringMatching(/Nothing runnable at/) });
  });
});

describe("threads that wait their turn", () => {
  const queued = (text: string, by: "user" | "coordinator" = "coordinator", after: string | null = null) => ({ text, by, after });
  /** Its turn ends a moment before its slot is free. The extension hears of that from `freed`. */
  const free = (runner: AgentRunner, ...ids: string[]) => expect.poll(() => ids.some((id) => runner.isBusy(id))).toBe(false);

  it("start oldest first as slots come free, and say when they are done", async () => {
    const { threads, runner, stored, finished, until } = await setup();
    try {
      const one = await threads.create({ name: "One", agent: "codex", queued: queued("please wait") });
      const two = await threads.create({ name: "Two", agent: "codex", queued: queued("hello") });
      const mine = await threads.create({ name: "Mine", agent: "codex", queued: queued("hello", "user") });
      const later = await threads.create({ name: "Later", agent: "codex", queued: queued("hello", "coordinator", "one") });
      runner.startQueued(1);
      await until(one.id, (x) => x.status === "running");
      // What the user started themselves does not wait for a slot.
      await until(mine.id, (x) => x.queued === null && x.status === "idle" && x.said !== null);
      runner.startQueued(1);
      expect(threads.get(two.id).queued).not.toBeNull();
      await runner.interrupt(one.id);
      await until(one.id, (x) => x.status === "idle");
      await free(runner, one.id, mine.id);
      runner.startQueued(1);
      await until(two.id, (x) => x.status === "idle" && x.said !== null);
      await expect.poll(() => finished.map(([id]) => id).sort()).toEqual(["mine", "two"]);
      expect(threads.get(two.id)).toMatchObject({ askedBy: "coordinator", branch: "ac/two" });
      // The first is not merged, so what builds on it still waits.
      runner.startQueued(5);
      expect(threads.get(later.id)).toMatchObject({ worktreePath: null, queued: { text: "hello" } });
      await runner.start(later.id);
      await until(later.id, (x) => x.status === "idle" && x.said !== null);
      expect(stored.filter((e) => e.type === "user-message").map((e) => e.payload.text).sort()).toEqual(["hello", "hello", "hello", "please wait"]);
    } finally {
      await runner.dispose();
    }
  });

  it("excludes a different folder task in a window with a stale task list", async () => {
    const { threads, runner, repo, root, until } = await setup();
    const a = await threads.create({ name: "A", agent: "codex", place: "folder" });
    const b = await threads.create({ name: "B", agent: "codex", place: "folder", queued: queued("hello") });
    const other = (await openWorkspace({ root, mode: "extension", name: "app", repoRoot: repo })).threads!;
    const second = new AgentRunner(other, () => null, {
      changed: () => undefined,
      delta: () => undefined,
      activity: () => undefined,
      failed: (_id, err) => {
        throw err;
      },
    });
    try {
      await runner.send(a.id, "please wait");
      await until(a.id, (t) => t.status === "running");
      await expect(second.send(b.id, "now")).rejects.toThrow(/working in your folder/);
      await second.start(b.id);
      expect(other.get(b.id).queued?.text).toBe("hello");
      await runner.interrupt(a.id);
      await free(runner, a.id);
      await second.start(b.id);
      expect(other.get(b.id).queued).toBeNull();
    } finally {
      await runner.dispose();
      await second.dispose();
    }
  });

  it("work in the user's folder one at a time, and only read when that is all they may do", async () => {
    const { repo, threads, runner, until } = await setup();
    try {
      const look = await threads.create({ name: "Look", agent: "codex", place: "read-only" });
      await runner.send(look.id, "show settings");
      await until(look.id, (x) => x.status === "idle" && x.said !== null);
      const said = (await threads.events(look.id)).records.findLast((e) => e.type === "agent-message");
      const { started } = JSON.parse(said?.type === "agent-message" ? said.payload.text : "");
      expect(started).toMatchObject({ cwd: repo, sandbox: "read-only", developerInstructions: expect.stringContaining("not change them") });

      const a = await threads.create({ name: "A", agent: "codex", place: "folder" });
      const b = await threads.create({ name: "B", agent: "codex", place: "folder", queued: queued("write b.txt") });
      await runner.send(a.id, "please wait");
      await until(a.id, (x) => x.status === "running");
      runner.startQueued(5);
      await expect(runner.send(b.id, "now")).rejects.toThrow(/A is working in your folder/);
      await runner.interrupt(a.id);
      await until(a.id, (x) => x.status === "idle");
      await free(runner, a.id);
      runner.startQueued(5);
      await until(b.id, (x) => x.status === "idle" && x.said !== null);
      expect(existsSync(path.join(repo, "b.txt"))).toBe(true);
      expect(git(repo, "worktree", "list").trim().split("\n")).toHaveLength(1);
    } finally {
      await runner.dispose();
    }
  });

  it("say why when they could not start", async () => {
    const { repo, threads, runner, finished, until } = await setup();
    try {
      const t = await threads.create({ name: "Late", agent: "codex", queued: queued("hello") });
      git(repo, "checkout", "-q", "--detach");
      runner.startQueued(5);
      await until(t.id, (x) => x.note !== null);
      expect(threads.get(t.id)).toMatchObject({ queued: null, note: expect.stringMatching(/detached commit/) });
      await expect.poll(() => finished).toEqual([["late", "failed"]]);
    } finally {
      await runner.dispose();
    }
  });
});
