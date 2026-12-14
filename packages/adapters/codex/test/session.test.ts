import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { CodexAdapter } from "../src/index";
import type { CodexSession } from "../src/session";
import { fakeCodex, recorder, tempDir } from "./helpers";

function adapter() {
  const bin = fakeCodex();
  return new CodexAdapter({ override: () => bin, clientVersion: "0.0.0-test" });
}

async function start(resumeSessionId: string | null = null) {
  const cwd = tempDir("ac-wt-");
  const rec = recorder();
  const session = (await adapter().start({ cwd, resumeSessionId, instructions: null, listener: rec.listener })) as CodexSession;
  return { cwd, rec, session };
}

describe("Codex session", () => {
  it("starts a thread, streams a reply and reports usage", async () => {
    const { rec, session } = await start();
    try {
      expect(session.sessionId).toBe("thr_new");
      expect(session.resumed).toBe(false);
      await session.send("hello");
      const done = await rec.next("turn-complete");
      expect(done.payload).toEqual({ turnId: "turn_1", status: "completed", error: null });
      const types = rec.events.map((e) => e.type);
      expect(types).toEqual(["turn-started", "agent-message", "usage", "turn-complete"]);
      const msg = await rec.next("agent-message");
      // The client name Codex sees is the extension's own.
      expect(msg.payload.text).toBe("Hello from fake Codex (client agent-coordinator).");
      expect(rec.deltas.join("")).toBe(msg.payload.text);
      const usage = await rec.next("usage");
      expect(usage.payload.usage.lastTurn.input).toBe(1200);
      expect(usage.payload.usage.total.total).toBe(1500);
      expect(usage.payload.usage.contextWindow).toBe(200000);
    } finally {
      await session.dispose();
    }
  });

  it("asks before running a command and runs it once allowed", async () => {
    const { rec, session } = await start();
    try {
      await session.send("please run the tests");
      const ask = await rec.next("approval-request");
      expect(ask.payload).toMatchObject({ kind: "command", title: "node -e ok", reason: "Check that node runs" });
      expect(rec.events.some((e) => e.type === "tool-call")).toBe(false);
      expect(session.respond(ask.payload.requestId, "allow")).toBe(true);
      // A second answer to the same request is refused.
      expect(session.respond(ask.payload.requestId, "allow")).toBe(false);
      const ran = await rec.next("tool-call");
      expect(ran.payload).toMatchObject({ tool: "command", title: "node -e ok", status: "completed", exitCode: 0, output: "ok\n" });
      await rec.next("turn-complete");
    } finally {
      await session.dispose();
    }
  });

  it("tells Codex when a command is denied", async () => {
    const { rec, session } = await start();
    try {
      await session.send("run it");
      const ask = await rec.next("approval-request");
      session.respond(ask.payload.requestId, "deny");
      const ran = await rec.next("tool-call");
      expect(ran.payload.status).toBe("declined");
      const msg = await rec.next("agent-message");
      expect(msg.payload.text).toBe("You declined the command.");
    } finally {
      await session.dispose();
    }
  });

  it("lets edits inside the worktree through without asking", async () => {
    const { cwd, rec, session } = await start();
    try {
      await session.send("write notes.txt");
      const change = await rec.next("file-change");
      expect(change.payload).toMatchObject({
        status: "completed",
        files: [{ path: "notes.txt", kind: "add", added: 1, removed: 0 }],
      });
      expect(existsSync(path.join(cwd, "notes.txt"))).toBe(true);
      expect(rec.events.some((e) => e.type === "approval-request")).toBe(false);
    } finally {
      await session.dispose();
    }
  });

  it("asks about an edit outside the worktree", async () => {
    const { cwd, rec, session } = await start();
    try {
      await session.send("edit something outside");
      const ask = await rec.next("approval-request");
      expect(ask.payload.kind).toBe("file-change");
      session.respond(ask.payload.requestId, "deny");
      const change = await rec.next("file-change");
      expect(change.payload.status).toBe("declined");
      expect(existsSync(path.join(cwd, "..", "outside.txt"))).toBe(false);
    } finally {
      await session.dispose();
    }
  });

  it("asks about a move whose destination is outside the worktree", async () => {
    const { cwd, rec, session } = await start();
    try {
      writeFileSync(path.join(cwd, "a.txt"), "a\n");
      const target = `moved-${path.basename(cwd)}.txt`;
      await session.send(`move a.txt to ../${target}`);
      const ask = await rec.next("approval-request");
      expect(ask.payload.kind).toBe("file-change");
      session.respond(ask.payload.requestId, "deny");
      expect((await rec.next("file-change")).payload.status).toBe("declined");
      expect(existsSync(path.join(cwd, "..", target))).toBe(false);
    } finally {
      await session.dispose();
    }
  });

  it("asks about an edit through a link that leads out of the worktree", async () => {
    const { cwd, rec, session } = await start();
    const elsewhere = tempDir("ac-elsewhere-");
    // A junction on Windows, which needs no special rights; a symbolic link elsewhere.
    symlinkSync(elsewhere, path.join(cwd, "linked"), process.platform === "win32" ? "junction" : "dir");
    try {
      await session.send("write linked/notes.txt");
      const ask = await rec.next("approval-request");
      expect(ask.payload.kind).toBe("file-change");
      session.respond(ask.payload.requestId, "deny");
      await rec.next("turn-complete");
      expect(existsSync(path.join(elsewhere, "notes.txt"))).toBe(false);
    } finally {
      await session.dispose();
    }
  });

  it("still lets edits in a new folder inside the worktree through", async () => {
    const { cwd, rec, session } = await start();
    mkdirSync(path.join(cwd, "src"));
    try {
      await session.send("write src/new.txt");
      expect((await rec.next("file-change")).payload.status).toBe("completed");
      expect(rec.events.some((e) => e.type === "approval-request")).toBe(false);
    } finally {
      await session.dispose();
    }
  });

  it("takes another message after a turn that ended before Codex answered", async () => {
    const { rec, session } = await start();
    try {
      await session.send("fail fast");
      const done = await rec.next("turn-complete");
      expect(done.payload).toMatchObject({ status: "failed", error: "fast failure" });
      await session.send("hello again");
      await rec.next("agent-message");
    } finally {
      await session.dispose();
    }
  });

  it("stops a turn when interrupted", async () => {
    const { rec, session } = await start();
    try {
      await session.send("wait for me");
      await rec.next("turn-started");
      await session.interrupt();
      const done = await rec.next("turn-complete");
      expect(done.payload.status).toBe("interrupted");
    } finally {
      await session.dispose();
    }
  });

  it("reports the agent stopping mid-turn, with its own last words", async () => {
    const { rec, session } = await start();
    await session.send("crash now");
    const err = await rec.next("error");
    expect(err.payload.message).toMatch(/^Codex stopped \(exit 3\) during the turn/);
    expect(err.payload.detail).toBe("fatal: fake crash");
    const done = await rec.next("turn-complete");
    expect(done.payload.status).toBe("failed");
    expect(rec.closed).toBe(true);
    await session.dispose();
  });

  it("resumes the agent's own session, or starts fresh when it is gone", async () => {
    const resumed = await start("thr_old");
    expect(resumed.session.sessionId).toBe("thr_old");
    expect(resumed.session.resumed).toBe(true);
    await resumed.session.dispose();

    const fresh = await start("thr_gone");
    expect(fresh.session.sessionId).toBe("thr_new");
    expect(fresh.session.resumed).toBe(false);
    await fresh.session.dispose();
  });
});
