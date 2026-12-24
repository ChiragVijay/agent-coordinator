#!/usr/bin/env node
// A stand-in for the `codex` CLI, used by the tests. It answers `--version` and
// `login status`, and `app-server` speaks the same newline-delimited JSON-RPC as Codex,
// replaying short scripted turns chosen by words in the user's message:
//   "run"     asks to run a command, then reports it ran (or was declined)
//   "write X" edits file X inside the worktree (asking the client about the edit first)
//   "outside" asks to edit a file outside the worktree
//   "wait"    keeps the turn open until it is interrupted
//   "crash"   prints to stderr and exits with code 3
//   "move A to B" moves file A to B (asking about the edit first)
//   "fail fast" reports the turn finished, as failed, before answering turn/start
//   "show settings" replies with what the client asked for, as JSON
//   "say: X"  replies with X
// Only the user's own words count: the last part of the input, without the coordinator's <project> block.
// Anything else gets a short streamed reply.
// FAKE_CODEX_SANDBOX=none makes it report a session without a sandbox.
import { writeFileSync } from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);

if (args[0] === "--version") {
  process.stdout.write("codex-cli 9.9.9-fake\n");
  process.exit(0);
}
if (args[0] === "login" && args[1] === "status") {
  if (process.env.FAKE_CODEX_LOGGED_OUT === "1") {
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

const cwd = process.cwd();
let clientName = "";
/** How many more times resuming "thr_shared" finds another process still using it. */
let releases = 2;
let started = null;
let turnParams = null;
let threadId = "";
let turnSeq = 0;
let itemSeq = 0;
let requestSeq = 1000;
let current = null;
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
  if (text.includes("crash")) {
    process.stderr.write("fatal: fake crash\n");
    process.exit(3);
  }
  if (text.includes("wait")) return; // finished by turn/interrupt
  if (text.includes("run")) {
    const command = "node -e ok";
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
    const answer = await ask("item/fileChange/requestApproval", { threadId, turnId, itemId: it.id, reason: null, grantRoot: null });
    const ok = answer.decision === "accept" || answer.decision === "acceptForSession";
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
    const answer = await ask("item/fileChange/requestApproval", { threadId, turnId, itemId: it.id, reason: null, grantRoot: null });
    const ok = answer.decision === "accept" || answer.decision === "acceptForSession";
    if (ok) writeFileSync(target, "hello\n");
    notify("item/completed", { threadId, turnId, item: { ...it, status: ok ? "completed" : "declined" } });
    await message(turnId, ok ? `Wrote ${path.basename(target)}.` : "The edit was declined.");
    return finish(turnId, "completed");
  }
  await message(turnId, `Hello from fake Codex (client ${clientName}).`);
  finish(turnId, "completed");
}

function opened(id, p) {
  const type = process.env.FAKE_CODEX_SANDBOX === "none" ? "dangerFullAccess" : p.sandbox === "read-only" ? "readOnly" : "workspaceWrite";
  send({ id, result: { thread: { id: threadId }, cwd: p.cwd, approvalPolicy: p.approvalPolicy, sandbox: { type } } });
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === undefined) {
    waiting.get(msg.id)?.(msg.result ?? {});
    waiting.delete(msg.id);
    return;
  }
  const p = msg.params ?? {};
  switch (msg.method) {
    case "initialize":
      clientName = p.clientInfo?.name ?? "";
      return send({ id: msg.id, result: { userAgent: "fake", codexHome: cwd, platformFamily: "unix", platformOs: "linux" } });
    case "initialized":
      return;
    case "config/read":
      return send({ id: msg.id, result: { config: { developer_instructions: process.env.FAKE_CODEX_INSTRUCTIONS ?? null }, origins: {}, layers: null } });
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
      const text = (p.input?.at(-1)?.text ?? "").replace(/^<project>[\s\S]*<\/project>\s*/, "");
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
