#!/usr/bin/env node
// A stand-in for the `codex` CLI, used by the tests. It answers `--version` and
// `login status`, and `app-server` speaks the same newline-delimited JSON-RPC as Codex,
// replaying short scripted turns chosen by words in the user's message:
//   "run"     asks to run a command, then reports it ran (or was declined)
//   "write X" edits file X, asking first when Codex would: outside the worktree or in one of
//             its protected folders, and always when every command asks
//   "outside" edits a file outside the worktree
//   "tool"    asks to use an MCP tool
//   "form"    has an MCP server ask the user to fill in a form
//   "wait"    keeps the turn open until it is interrupted
//   "background" the same, with a command still running when it is
//   "helper"  has a helper agent ask for an edit, and ends the turn without waiting for the answer
//   "goal"    starts a second turn by itself after the first
//   "crash"   prints to stderr and exits with code 3
//   "move A to B" moves file A to B (asking as "write" does)
//   "fail fast" reports the turn finished, as failed, before answering turn/start
//   "show settings" replies with what the client asked for, as JSON
//   "say: X"  replies with X
//   "limit N" does a step, then finds the plan used up, with the reset N seconds from now ("limit" alone: not said when)
//   "fail"    retries once, then fails with the same message twice, as Codex does
// Anything else gets a short streamed reply.
// Only the user's own words count: the last part of the input, without what the coordinator is told along with them.
// FAKE_CODEX_SANDBOX=none makes it report a session without a sandbox.
// FAKE_CODEX_PROVIDER=own signs out but needs no sign-in, like a local model.
// FAKE_CODEX_PLAN=<percent> signs in with ChatGPT, with that much of the 5-hour limit used.
// FAKE_CODEX_VERSION is the version it says it is.
// FAKE_CODEX_LOG names a file that gets every request it is sent, one JSON line each.
import { appendFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);

if (args[0] === "--version") {
  process.stdout.write(`codex-cli ${process.env.FAKE_CODEX_VERSION ?? "9.9.9-fake"}\n`);
  process.exit(0);
}
if (args[0] === "login" && args[1] === "status") {
  if (process.env.FAKE_CODEX_BAD_CONFIG === "1") {
    process.stderr.write("Error loading configuration: config.toml:1:7: expected a value\n");
    process.exit(1);
  }
  if (process.env.FAKE_CODEX_LOGGED_OUT === "1" || process.env.FAKE_CODEX_PROVIDER === "own") {
    process.stderr.write("Not logged in\n");
    process.exit(1);
  }
  process.stderr.write("Logged in using ChatGPT\n");
  process.exit(0);
}
if (args[0] !== "app-server") {
  process.stderr.write(`fake codex: unknown command ${args.join(" ")}\n`);
  process.exit(2);
}

const model = (name, isDefault, efforts) => ({
  id: name.toLowerCase(),
  model: name.toLowerCase(),
  displayName: name,
  description: `${name}, for the tests`,
  isDefault,
  supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort, description: "" })),
  defaultReasoningEffort: "medium",
});
const MODELS = [model("Fake-Large", true, ["low", "medium", "high"]), model("Fake-Small", false, ["low", "medium"])];

const cwd = process.cwd();
let clientName = "";
let started = null;
let turnParams = null;
let threadId = "";
let turnSeq = 0;
let itemSeq = 0;
let requestSeq = 1000;
let current = null;
let policy = "";
/** How many more times resuming "thr_shared" finds another process still using it. */
let releases = 2;
const waiting = new Map();
const totals = { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 };

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const notify = (method, params) => send({ method, params });
const ask = (method, params) =>
  new Promise((resolve) => {
    const id = requestSeq++;
    waiting.set(id, resolve);
    send({ method, id, params });
  });

function item(type, fields) {
  return { type, id: `item_${++itemSeq}`, ...fields };
}

const rateLimits = (usedPercent, resetsAt) => ({
  limitId: "codex",
  limitName: null,
  primary: { usedPercent, windowDurationMins: 300, resetsAt },
  secondary: { usedPercent: 18, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 300_000 },
  credits: { hasCredits: false, unlimited: false, balance: null },
  individualLimit: null,
  planType: "plus",
  rateLimitReachedType: null,
});

const shell = (command) => `/bin/bash -lc '${command}'`;

/** Whether Codex would ask about writing `file`. */
function asksToWrite(file) {
  const rel = path.relative(cwd, file);
  return policy === "untrusted" || started?.sandbox === "read-only" || rel.startsWith("..") || path.isAbsolute(rel) || /^\.(git|codex|agents)\b/.test(rel);
}

async function message(turnId, text) {
  const it = item("agentMessage", { text: "" });
  notify("item/started", { threadId, turnId, item: it });
  const half = Math.ceil(text.length / 2);
  notify("item/agentMessage/delta", { threadId, turnId, itemId: it.id, delta: text.slice(0, half) });
  notify("item/agentMessage/delta", { threadId, turnId, itemId: it.id, delta: text.slice(half) });
  notify("item/completed", { threadId, turnId, item: { ...it, text } });
}

function finish(turnId, status) {
  const last = { totalTokens: 1500, inputTokens: 1200, cachedInputTokens: 400, outputTokens: 300, reasoningOutputTokens: 50 };
  for (const k of Object.keys(totals)) totals[k] += last[k];
  notify("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: { total: { ...totals }, last, modelContextWindow: 200000 } });
  notify("turn/completed", { threadId, turn: { id: turnId, status, error: null, items: [] } });
  current = null;
}

async function allowed(turnId, itemId, files) {
  if (!files.some(asksToWrite)) return true;
  const answer = await ask("item/fileChange/requestApproval", { threadId, turnId, itemId, startedAtMs: 0, reason: null, grantRoot: null });
  return answer.decision === "accept" || answer.decision === "acceptForSession";
}

async function runTurn(turnId, text) {
  notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress", items: [] } });
  if (text.includes("show settings")) {
    await message(turnId, JSON.stringify({ started, turn: turnParams }));
    return finish(turnId, "completed");
  }
  if (text.startsWith("say: ")) {
    await message(turnId, text.slice(5));
    return finish(turnId, "completed");
  }
  const limit = text.match(/^limit ?([-\d.]*)$/);
  if (limit) {
    await message(turnId, "Half of it is done.");
    const resetsAt = limit[1] ? Math.ceil(Date.now() / 1000 + Number(limit[1])) : null;
    if (resetsAt) notify("account/rateLimits/updated", { rateLimits: rateLimits(100, resetsAt) });
    const error = { message: "You’ve hit your usage limit. Try again later.", codexErrorInfo: "usageLimitExceeded", additionalDetails: null };
    notify("error", { threadId, turnId, error, willRetry: false });
    notify("turn/completed", { threadId, turn: { id: turnId, status: "failed", error, items: [] } });
    current = null;
    return;
  }
  if (text.includes("crash")) {
    process.stderr.write("fatal: fake crash\n");
    process.exit(3);
  }
  if (text.includes("wait")) return; // finished by turn/interrupt
  if (text.includes("background")) {
    const it = item("commandExecution", { command: shell("sleep 60"), cwd, status: "inProgress", aggregatedOutput: null, exitCode: null, durationMs: null });
    notify("item/started", { threadId, turnId, item: it });
    return;
  }
  if (text.includes("fail")) {
    const error = { message: "the model is unavailable", codexErrorInfo: null, additionalDetails: null };
    notify("error", { threadId, turnId, error: { ...error, message: "Reconnecting... 1/5" }, willRetry: true });
    notify("error", { threadId, turnId, error, willRetry: false });
    notify("turn/completed", { threadId, turn: { id: turnId, status: "failed", error, items: [] } });
    current = null;
    return;
  }
  if (text.includes("helper")) {
    const helper = { threadId: "thr_helper", turnId: "turn_helper" };
    const it = item("fileChange", { status: "inProgress", changes: [{ path: path.join(cwd, "..", "helper.txt"), kind: { type: "add" }, diff: "x\n" }] });
    notify("item/started", { ...helper, item: it });
    const answered = ask("item/fileChange/requestApproval", { ...helper, itemId: it.id, startedAtMs: 0, reason: null, grantRoot: null });
    finish(turnId, "completed");
    const answer = await answered;
    process.stderr.write(`helper was told ${answer.decision}\n`);
    return;
  }
  if (text.includes("tool") || text.includes("form")) {
    const _meta = { codex_approval_kind: "mcp_tool_call", tool_name: "make_note", tool_description: "Writes a note", tool_params: { text: "hi" }, persist: ["session", "always"] };
    const answer = await ask("mcpServer/elicitation/request", {
      threadId,
      turnId,
      serverName: "demo",
      mode: "form",
      _meta: text.includes("tool") ? _meta : null,
      message: "Allow the demo MCP server to run tool \"make_note\"?",
      requestedSchema: { type: "object", properties: {} },
    });
    await message(turnId, `Told ${JSON.stringify(answer)}`);
    return finish(turnId, "completed");
  }
  if (text.includes("run")) {
    const command = shell("node -e ok");
    const it = item("commandExecution", { command, cwd, status: "inProgress", aggregatedOutput: null, exitCode: null, durationMs: null });
    notify("item/started", { threadId, turnId, item: it });
    const answer = await ask("item/commandExecution/requestApproval", {
      kind: "command",
      threadId,
      turnId,
      itemId: it.id,
      command,
      cwd,
      reason: "Check that node runs",
    });
    const ok = answer.decision === "accept" || answer.decision === "acceptForSession";
    notify("item/completed", {
      threadId,
      turnId,
      item: { ...it, status: ok ? "completed" : "declined", aggregatedOutput: ok ? "ok\n" : null, exitCode: ok ? 0 : null, durationMs: 12 },
    });
    await message(turnId, ok ? "The command ran." : "You declined the command.");
    return finish(turnId, "completed");
  }
  const move = text.match(/move (\S+) to (\S+)/);
  if (move) {
    const from = path.join(cwd, move[1]);
    const to = path.resolve(cwd, move[2]);
    const it = item("fileChange", { status: "inProgress", changes: [{ path: from, kind: { type: "update", move_path: to }, diff: "" }] });
    notify("item/started", { threadId, turnId, item: it });
    const ok = await allowed(turnId, it.id, [from, to]);
    if (ok) writeFileSync(to, "moved\n");
    notify("item/completed", { threadId, turnId, item: { ...it, status: ok ? "completed" : "declined" } });
    await message(turnId, ok ? "Moved it." : "The move was declined.");
    return finish(turnId, "completed");
  }
  const write = text.match(/write (\S+)/);
  if (write || text.includes("outside")) {
    const target = write ? path.join(cwd, write[1]) : path.join(cwd, "..", "outside.txt");
    const it = item("fileChange", { status: "inProgress", changes: [{ path: target, kind: { type: "add" }, diff: "hello\n" }] });
    notify("item/started", { threadId, turnId, item: it });
    const ok = await allowed(turnId, it.id, [target]);
    if (ok) writeFileSync(target, "hello\n");
    notify("item/completed", { threadId, turnId, item: { ...it, status: ok ? "completed" : "declined" } });
    await message(turnId, ok ? `Wrote ${path.basename(target)}.` : "The edit was declined.");
    return finish(turnId, "completed");
  }
  await message(turnId, `Hello from fake Codex (client ${clientName}).`);
  finish(turnId, "completed");
  if (text.includes("goal")) {
    const next = `turn_${++turnSeq}`;
    current = next;
    await runTurn(next, "wait");
  }
}

function opened(id, p) {
  const asked = p.sandbox === "read-only" ? { type: "readOnly", networkAccess: false } : { type: "workspaceWrite", writableRoots: [], networkAccess: false };
  const sandbox = process.env.FAKE_CODEX_SANDBOX === "none" ? { type: "dangerFullAccess" } : asked;
  send({ id, result: { thread: { id: threadId, turns: [] }, cwd: p.cwd, approvalPolicy: p.approvalPolicy, approvalsReviewer: p.approvalsReviewer, sandbox } });
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === undefined) {
    waiting.get(msg.id)?.(msg.result ?? { error: msg.error });
    waiting.delete(msg.id);
    return;
  }
  const p = msg.params ?? {};
  if (process.env.FAKE_CODEX_LOG) appendFileSync(process.env.FAKE_CODEX_LOG, `${JSON.stringify(msg)}\n`);
  switch (msg.method) {
    case "initialize":
      clientName = p.clientInfo?.name ?? "";
      return send({ id: msg.id, result: { userAgent: "fake", codexHome: cwd, platformFamily: "unix", platformOs: "linux" } });
    case "initialized":
      return;
    case "config/read":
      return send({ id: msg.id, result: { config: { developer_instructions: process.env.FAKE_CODEX_INSTRUCTIONS ?? null, model: null, model_reasoning_effort: null }, origins: {}, layers: null } });
    case "model/list":
      return send({ id: msg.id, result: { data: MODELS, nextCursor: null } });
    case "account/read":
      return send({ id: msg.id, result: { account: process.env.FAKE_CODEX_PLAN ? { type: "chatgpt", email: null, planType: "plus" } : null, requiresOpenaiAuth: process.env.FAKE_CODEX_PROVIDER !== "own" } });
    case "account/rateLimits/read": {
      if (!process.env.FAKE_CODEX_PLAN) return send({ id: msg.id, error: { code: -32600, message: "chatgpt authentication required to read rate limits" } });
      const plan = rateLimits(Number(process.env.FAKE_CODEX_PLAN), Math.floor(Date.now() / 1000) + 3600);
      return send({ id: msg.id, result: { ordinaryUsageAllowed: true, rateLimits: plan, rateLimitsByLimitId: { codex: plan }, rateLimitResetCredits: null } });
    }
    case "thread/start":
      started = { method: msg.method, ...p };
      threadId = "thr_new";
      return opened(msg.id, p);
    case "thread/resume":
      if (p.threadId === "thr_shared" && releases-- > 0) {
        return send({ id: msg.id, error: { code: -32600, message: "thread thr_shared already has an active writer" } });
      }
      if (p.threadId === "thr_gone") return send({ id: msg.id, error: { code: -32600, message: "no rollout found" } });
      started = { method: msg.method, ...p };
      threadId = p.threadId;
      return opened(msg.id, p);
    case "turn/start": {
      const turnId = `turn_${++turnSeq}`;
      current = turnId;
      turnParams = p;
      policy = p.approvalPolicy;
      const text = (p.input?.at(-1)?.text ?? "").replace(/^<project>[\s\S]*<\/project>\s*/, "").replace(/^<earlier-in-this-chat>[\s\S]*<\/earlier-in-this-chat>\s*/, "");
      if (text.includes("fail fast")) {
        notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress", items: [] } });
        notify("turn/completed", { threadId, turn: { id: turnId, status: "failed", error: { message: "fast failure" }, items: [] } });
        current = null;
        return send({ id: msg.id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
      }
      send({ id: msg.id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
      void runTurn(turnId, text);
      return;
    }
    case "turn/interrupt":
      send({ id: msg.id, result: {} });
      if (current) finish(current, "interrupted");
      return;
    default:
      if (msg.id !== undefined) send({ id: msg.id, error: { code: -32601, message: `unknown method ${msg.method}` } });
  }
});
rl.on("close", () => process.exit(0));
