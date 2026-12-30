/**
 * Checks what the adapter sends and reads against the real Codex, which the other tests only
 * imitate. Runs when AC_CODEX names a `codex` executable (CI installs one), with a scripted
 * model on this machine in place of the real one, so it needs no account:
 *   AC_CODEX=/path/to/codex pnpm --filter @agent-coordinator/adapter-codex test
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ModelChoice, NO_CHOICE, type ThreadEvent } from "@agent-coordinator/core";
import { AgentRunner, GO_ON, openWorkspace } from "@agent-coordinator/core/node";
import { CodexAdapter } from "../src/index";
import { recorder, tempDir } from "./helpers";

const CODEX = process.env.AC_CODEX;
type Step = { text: string } | { command: string } | { ranOut: number };

/** The model and reasoning of every request, in order, and what the last one held of the conversation. */
const asked: [model: string, effort: string | undefined][] = [];
let lastInput = "";

/** Speaks just enough of the Responses API for Codex to run the scripted steps, one per request. */
function startModel(steps: Step[]): Promise<Server> {
  let n = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      if (!body) return;
      const sent = JSON.parse(body) as { model: string; reasoning?: { effort?: string }; input: unknown };
      lastInput = JSON.stringify(sent.input);
      asked.push([sent.model, sent.reasoning?.effort]);
    });
    if (req.method === "GET") return void res.end(JSON.stringify({ object: "list", data: [], models: [] }));
    const step = steps[n++] ?? { text: "done" };
    if ("ranOut" in step) {
      res.writeHead(429, { "content-type": "application/json", "x-codex-primary-used-percent": "100", "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-at": String(step.ranOut) });
      return void res.end(JSON.stringify({ error: { type: "usage_limit_reached", message: "The usage limit has been reached", plan_type: "plus", resets_at: step.ranOut } }));
    }
    const item =
      "text" in step
        ? { type: "message", role: "assistant", id: `msg_${n}`, content: [{ type: "output_text", text: step.text, annotations: [] }] }
        : { type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name: "exec_command", arguments: JSON.stringify({ cmd: step.command }) };
    const usage = { input_tokens: 1000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 50, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 1050 };
    const event = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    res.writeHead(200, { "content-type": "text/event-stream" });
    event("response.created", { response: { id: `resp_${n}` } });
    event("response.output_item.added", { output_index: 0, item: "text" in step ? { ...item, content: [] } : item });
    if ("text" in step) event("response.output_text.delta", { item_id: `msg_${n}`, output_index: 0, content_index: 0, delta: step.text });
    event("response.output_item.done", { output_index: 0, item });
    event("response.completed", { response: { id: `resp_${n}`, output: [item], usage } });
    res.end();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

describe.skipIf(!CODEX)("the real Codex", { timeout: 60_000 }, () => {
  let server: Server;
  let steps: Step[];
  const log: string[] = [];
  const adapter = () => new CodexAdapter({ override: () => CODEX ?? null, clientVersion: "test", log: (l) => log.push(l) });

  beforeEach(async () => {
    steps = [];
    log.length = 0;
    server = await startModel(steps);
    const home = tempDir("ac-home-");
    writeFileSync(
      path.join(home, "config.toml"),
      `model = "test"\nmodel_provider = "local"\n[model_providers.local]\nname = "Local"\nbase_url = "http://127.0.0.1:${(server.address() as AddressInfo).port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n`,
    );
    vi.stubEnv("CODEX_HOME", home);
    vi.stubEnv("NO_PROXY", "127.0.0.1");
    vi.stubEnv("no_proxy", "127.0.0.1");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    server.closeAllConnections();
    server.close();
  });

  async function start(cwd: string, resumeSessionId: string | null = null) {
    const rec = recorder();
    return { rec, session: await adapter().start({ cwd, resumeSessionId, instructions: null, listener: rec.listener }) };
  }

  it("is ready with a provider that needs no sign-in", async () => {
    expect(await adapter().detect()).toMatchObject({ state: "ready", path: CODEX, models: { default: { model: "test", effort: null } } });
  });

  it("asks for the picked model and reasoning, and for the default again after that", async () => {
    steps.push({ text: "one" }, { text: "two" }, { text: "three" });
    const rec = recorder();
    let model = { model: "gpt-5.5", effort: "high" } as ModelChoice;
    const cwd = tempDir("ac-wt-");
    const session = await adapter().start({ cwd, resumeSessionId: null, instructions: null, model: () => model, listener: rec.listener });
    const turn = async () => {
      rec.clear();
      await session.send("hello");
      expect((await rec.next("turn-complete")).payload).toMatchObject({ status: "completed" });
      return asked.at(-1);
    };
    try {
      expect(await turn()).toEqual(["gpt-5.5", "high"]);
      model = { model: "gpt-5.5", effort: "low" };
      expect(await turn()).toEqual(["gpt-5.5", "low"]);
      model = NO_CHOICE;
      expect((await turn())?.[0]).toBe("test");
    } finally {
      await session.dispose();
    }
  });

  it("starts in the sandbox, runs a turn, and carries on or starts over", async () => {
    steps.push({ text: "Hello there" }, { text: "Hello again" });
    const cwd = tempDir("ac-wt-");
    const first = await start(cwd);
    await first.session.send("hello");
    expect((await first.rec.next("turn-complete")).payload).toMatchObject({ status: "completed", error: null });
    expect(first.rec.events.map((e) => e.type)).toEqual(["turn-started", "agent-message", "usage", "turn-complete"]);
    expect(first.rec.deltas.join("")).toBe("Hello there");
    expect((await first.rec.next("usage")).payload.usage.lastTurn).toMatchObject({ input: 1000, total: 1050 });
    // Still open here when the second one asks for it, as in a second window.
    const letGo = setTimeout(() => void first.session.dispose(), 1500);

    const second = await start(cwd, first.session.sessionId);
    clearTimeout(letGo);
    expect(second.session).toMatchObject({ resumed: true, sessionId: first.session.sessionId });
    await second.session.send("hello again");
    const usage = (await second.rec.next("usage")).payload.usage;
    expect([usage.lastTurn.total, usage.total.total]).toEqual([1050, 2100]);
    await second.session.dispose();

    const gone = await start(cwd, "01a2aa28-f62e-7533-ab57-875b9d5ffb99");
    expect(gone.session.resumed).toBe(false);
    await gone.session.dispose();
    // Codex confirmed the sandbox and the reviewer each time.
    expect(log.filter((l) => l.includes("no sandbox"))).toEqual([]);
  });

  it("says that the plan has run out and until when, and goes on where it was", async () => {
    const reset = Math.floor(Date.now() / 1000) + 5400;
    steps.push({ ranOut: reset }, { text: "Here it is" });
    const cwd = tempDir("ac-wt-");
    const codex = adapter();
    const first = recorder();
    const session = await codex.start({ cwd, resumeSessionId: null, instructions: null, listener: first.listener });
    await session.send("find the needle");
    const { status, error, limit } = (await first.next("turn-complete")).payload;
    expect({ status, limit }).toEqual({ status: "failed", limit: { resetsAt: new Date(reset * 1000).toISOString() } });
    expect(error).toMatch(/usage limit.*try again at .*\d:\d\d [AP]M\./i);
    expect(codex.usage).toMatchObject({ state: "plan", windows: [{ name: "5-hour limit", usedPercent: 100 }] });
    await session.dispose();
    // As after a restart of VS Code: what was asked is still in Codex's own record.
    const second = await start(cwd, session.sessionId);
    expect(second.session.resumed).toBe(true);
    await second.session.send(GO_ON);
    expect((await second.rec.next("agent-message")).payload.text).toBe("Here it is");
    expect(lastInput).toContain("find the needle");
    await second.session.dispose();
    // Without a ChatGPT sign-in there is no plan to read.
    await codex.readUsage();
    expect(codex.usage).toEqual({ state: "none" });
  });

  it("asks about a forced delete and an edit to git's own data, and takes no for an answer", async () => {
    const cwd = tempDir("ac-wt-");
    execFileSync("git", ["init", "-q", cwd]);
    mkdirSync(path.join(cwd, "src"));
    steps.push(
      { command: "rm -rf 'src'" },
      { command: "apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: .git/hooks/post-checkout\n+x\n*** End Patch\nEOF" },
    );
    const { rec, session } = await start(cwd);
    try {
      await session.send("go");
      const remove = await rec.next("approval-request");
      expect(remove.payload).toMatchObject({ kind: "command", title: "rm -rf 'src'" });
      rec.clear();
      expect(session.respond(remove.payload.requestId, "deny")).toBe(true);
      expect((await rec.next("tool-call")).payload).toMatchObject({ title: "rm -rf 'src'", status: "declined" });
      const edit = await rec.next("approval-request");
      expect(edit.payload).toMatchObject({ kind: "file-change", title: "Edit .git/hooks/post-checkout, which Codex protects" });
      session.respond(edit.payload.requestId, "deny");
      expect((await rec.next("file-change")).payload.status).toBe("declined");
      expect((await rec.next("turn-complete")).payload.status).toBe("completed");
      expect([existsSync(path.join(cwd, "src")), existsSync(path.join(cwd, ".git/hooks/post-checkout"))]).toEqual([true, false]);
    } finally {
      await session.dispose();
    }
  });

  it("works with what the setup put in its worktree, and cannot change the record of it", async () => {
    const repo = tempDir("ac-repo-");
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd: repo, encoding: "utf8" });
    git("init", "-q", "-b", "main");
    writeFileSync(path.join(repo, ".gitignore"), ".env\nnode_modules\n");
    git("add", ".");
    git("commit", "-qm", "init");
    writeFileSync(path.join(repo, ".env"), "PORT=4000\n");
    const setup = { command: "mkdir node_modules && echo installed > node_modules/x", files: [".env"] };
    const { threads } = await openWorkspace({ root: tempDir("ac-store-"), mode: "extension", name: "app", repoRoot: repo, worktreeRoot: tempDir("ac-trees-"), setup: async () => setup });
    const events: ThreadEvent[] = [];
    const runner = new AgentRunner(threads!, () => adapter(), { changed: (_id, e) => void events.push(...e), delta: () => undefined, activity: () => undefined, failed: (_id, err) => log.push(String(err)) });
    const record = "$(git rev-parse --git-path agent-coordinator-copies.json)";
    steps.push({ command: "cat .env node_modules/x" }, { command: `echo '{}' > ${record}` });
    try {
      const t = await threads!.create({ name: "Set up", agent: "codex" });
      await runner.send(t.id, "go");
      await expect.poll(() => events.some((e) => e.type === "turn-complete"), { timeout: 20_000 }).toBe(true);
      const ran = events.flatMap((e) => (e.type === "tool-call" ? [e.payload] : []));
      expect(ran[0]).toMatchObject({ status: "completed", output: expect.stringMatching(/PORT=4000\s+installed/) });
      expect(ran[1]).toMatchObject({ status: "failed" });
      const kept = execFileSync("git", ["rev-parse", "--git-path", "agent-coordinator-copies.json"], { cwd: t.worktreePath!, encoding: "utf8" }).trim();
      expect(Object.keys(JSON.parse(readFileSync(kept, "utf8")))).toEqual([".env"]);
    } finally {
      await runner.dispose();
    }
  });
});
