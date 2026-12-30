import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodexAdapter } from "../src/index";
import type { CodexSession } from "../src/session";
import { fakeCodex, recorder, tempDir } from "./helpers";

const log: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  log.length = 0;
});

function adapter() {
  const bin = fakeCodex();
  return new CodexAdapter({ override: () => bin, clientVersion: "0.0.0-test", log: (l) => log.push(l) });
}

async function start(resumeSessionId: string | null = null) {
  const cwd = tempDir("ac-wt-");
  const rec = recorder();
  const session = (await adapter().start({ cwd, resumeSessionId, instructions: null, listener: rec.listener })) as CodexSession;
  return { cwd, rec, session };
}

/** Keeps every request the fake is sent, to check what Codex is asked for. */
function requests() {
  const file = path.join(tempDir("ac-log-"), "requests.jsonl");
  vi.stubEnv("FAKE_CODEX_LOG", file);
  return (method: string) =>
    readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { method?: string; params: Record<string, unknown> })
      .find((m) => m.method === method)?.params;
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
      expect(rec.activity.at(-1)).toBeNull();
      expect(session.respond(ask.payload.requestId, "allow")).toBe(true);
      expect(rec.activity.at(-1)).toBe("Running node -e ok");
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

  it("works in the sandbox and has Codex ask the user, not a model, about leaving it", async () => {
    const sent = requests();
    for (const resume of [null, "thr_old"]) {
      const { rec, session } = await start(resume);
      await session.send("hello");
      await rec.next("turn-complete");
      await session.dispose();
    }
    const asked = { approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: "workspace-write" };
    expect(sent("thread/start")).toMatchObject(asked);
    expect(sent("thread/resume")).toMatchObject({ ...asked, threadId: "thr_old", excludeTurns: true });
    expect(sent("turn/start")).toMatchObject({ approvalPolicy: "on-request", approvalsReviewer: "user" });
  });

  it("asks before every command when Codex reports no sandbox", async () => {
    const sent = requests();
    vi.stubEnv("FAKE_CODEX_SANDBOX", "none");
    const { rec, session } = await start();
    try {
      await session.send("write notes.txt");
      // The worktree's own files still need no question.
      expect((await rec.next("file-change")).payload.status).toBe("completed");
      expect(rec.events.some((e) => e.type === "approval-request")).toBe(false);
      expect(sent("turn/start")).toMatchObject({ approvalPolicy: "untrusted" });
    } finally {
      await session.dispose();
    }
  });

  it.each(["on-request", "untrusted"])("asks about an edit to a folder Codex protects (%s)", async (policy) => {
    if (policy === "untrusted") vi.stubEnv("FAKE_CODEX_SANDBOX", "none");
    const { cwd, rec, session } = await start();
    try {
      await session.send("write .git");
      const ask = await rec.next("approval-request");
      expect(ask.payload.title).toBe("Edit .git, which Codex protects");
      session.respond(ask.payload.requestId, "deny");
      await rec.next("turn-complete");
      expect(existsSync(path.join(cwd, ".git"))).toBe(false);
    } finally {
      await session.dispose();
    }
  });

  it.each([
    ["allow", { action: "accept", content: null, _meta: null }],
    ["allow-always", { action: "accept", content: null, _meta: { persist: "session" } }],
    ["deny", { action: "decline", content: null, _meta: null }],
  ] as const)("asks about an MCP tool, and passes on %s", async (decision, answer) => {
    const { rec, session } = await start();
    try {
      await session.send("use the tool");
      const ask = await rec.next("approval-request");
      expect(ask.payload).toMatchObject({ kind: "other", title: 'Use demo · make_note with {"text":"hi"}', reason: "Writes a note" });
      session.respond(ask.payload.requestId, decision);
      expect((await rec.next("agent-message")).payload.text).toBe(`Told ${JSON.stringify(answer)}`);
    } finally {
      await session.dispose();
    }
  });

  it("turns down a form it cannot show, so the turn goes on", async () => {
    const { rec, session } = await start();
    try {
      await session.send("fill in a form");
      expect((await rec.next("agent-message")).payload.text).toContain("does not support mcpServer/elicitation/request");
      expect(rec.events.some((e) => e.type === "approval-request")).toBe(false);
      expect(log).toContain("codex: turned down mcpServer/elicitation/request");
    } finally {
      await session.dispose();
    }
  });

  it("answers a helper agent's question nobody can answer once the turn is over", async () => {
    const { rec, session } = await start();
    try {
      await session.send("ask a helper");
      const ask = await rec.next("approval-request");
      expect(ask.payload.title).toMatch(/helper\.txt outside its folder$/);
      await rec.next("turn-complete");
      await expect.poll(() => log).toContain("codex stderr: helper was told decline");
      expect(session.respond(ask.payload.requestId, "allow")).toBe(false);
    } finally {
      await session.dispose();
    }
  });

  it("shows a retry as activity and a failure once", async () => {
    const { rec, session } = await start();
    try {
      await session.send("fail now");
      const done = await rec.next("turn-complete");
      expect(done.payload).toMatchObject({ status: "failed", error: "the model is unavailable" });
      expect(rec.events.some((e) => e.type === "error")).toBe(false);
      expect(rec.activity).toContain("Reconnecting... 1/5");
    } finally {
      await session.dispose();
    }
  });

  it("ends the agent process when a stopped turn leaves a command running", async () => {
    const { rec, session } = await start();
    await session.send("leave a command in the background");
    await expect.poll(() => rec.activity).toContain("Running sleep 60");
    await session.interrupt();
    await rec.next("turn-complete");
    expect((await rec.next("tool-call")).payload).toMatchObject({ title: "sleep 60", status: "interrupted" });
    expect(rec.closed).toBe(true);
    // It is on its way out already; whoever asks again waits until it is gone.
    await session.dispose();
    const { child } = session as unknown as { child: { exitCode: number | null; signalCode: string | null } };
    expect(child.exitCode ?? child.signalCode).not.toBeNull();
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

  it.each([true, false])("asks about an edit through a link that leads out of the worktree (to a folder that is there: %s)", async (there) => {
    vi.stubEnv("FAKE_CODEX_SANDBOX", "none");
    const { cwd, rec, session } = await start();
    const elsewhere = path.join(tempDir("ac-elsewhere-"), "to");
    if (there) mkdirSync(elsewhere);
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

  it("waits for another window to let go of the conversation", async () => {
    const { session } = await start("thr_shared");
    expect(session).toMatchObject({ sessionId: "thr_shared", resumed: true });
    await session.dispose();
  });
});

describe("when the plan runs out", () => {
  it("says until when, and what it heard about the plan", async () => {
    const bin = fakeCodex();
    let heard = 0;
    const codex = new CodexAdapter({ override: () => bin, clientVersion: "test", usageChanged: () => heard++ });
    const rec = recorder();
    const session = await codex.start({ cwd: tempDir("ac-wt-"), resumeSessionId: null, instructions: null, listener: rec.listener });
    try {
      await session.send("limit 3600");
      const { limit, status } = (await rec.next("turn-complete")).payload;
      expect(status).toBe("failed");
      expect(Math.abs(Date.parse(limit!.resetsAt!) - Date.now() - 3_600_000)).toBeLessThan(20_000);
      expect(codex.usage).toMatchObject({ state: "plan", plan: "Plus", windows: [{ name: "5-hour limit", usedPercent: 100, resetsAt: limit!.resetsAt }, { name: "Weekly limit", usedPercent: 18 }] });
      expect(heard).toBe(1);

      rec.clear();
      await session.send("limit");
      expect((await rec.next("turn-complete")).payload.limit).toEqual({ resetsAt: null });
      rec.clear();
      await session.send("fail");
      expect((await rec.next("turn-complete")).payload).not.toHaveProperty("limit");
    } finally {
      await session.dispose();
    }
  });

  it("reads how much of it is used, or that there is no plan", async () => {
    vi.stubEnv("FAKE_CODEX_PLAN", "42");
    const codex = adapter();
    await codex.readUsage();
    expect(codex.usage).toMatchObject({ state: "plan", windows: [{ name: "5-hour limit", usedPercent: 42 }, { name: "Weekly limit" }], credits: null });
    vi.unstubAllEnvs();
    await codex.readUsage();
    expect(codex.usage).toEqual({ state: "none" });
    const none = new CodexAdapter({ override: () => "/nowhere/codex", clientVersion: "test" });
    await none.readUsage();
    expect(none.usage).toMatchObject({ state: "failed", message: expect.stringContaining("/nowhere/codex") });
  });
});
