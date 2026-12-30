import { homedir } from "node:os";
import { type AgentStatus, messageOf, type ModelCatalog, type UsageReport } from "@agent-coordinator/core";
import {
  type CommandSpec,
  commandSpec,
  findOnPath,
  hostPlatform,
  killTree,
  type Platform,
  runCommand,
  type RunResult,
  spawnCommand,
} from "./command";
import { readModels } from "./models";
import { JsonRpcConnection } from "./rpc";
import { CLIENT_NAME } from "./session";
import { readUsage } from "./usage";

export const INSTALL_COMMAND = "npm install -g @openai/codex";
export const LOGIN_COMMAND = "codex login";

export interface DetectOptions {
  /** A path set in the settings; used instead of searching PATH. */
  override: string | null;
  /** The open folder, which can have Codex settings of its own. */
  cwd?: string | undefined;
  host?: Platform;
  run?: (spec: CommandSpec, timeoutMs: number) => Promise<RunResult>;
}

/** Finds the codex executable: the override when set, otherwise the first one on PATH. */
export async function resolveCodex(override: string | null, host: Platform = hostPlatform): Promise<string | null> {
  if (override) return (await host.isExecutable(override)) ? override : null;
  return findOnPath("codex", host);
}

/** Why there is no Codex to run. */
export const notFound = (override: string | null): string =>
  override ? `Nothing runnable at ${override}. Fix the path in the agentCoordinator.codex.path setting.` : "Codex isn't installed, or isn't on your PATH.";

/** Looks for Codex, reads its version and asks whether it is signed in. */
export async function detectCodex(opts: DetectOptions): Promise<AgentStatus> {
  const host = opts.host ?? hostPlatform;
  const run = opts.run ?? runCommand;
  const status: AgentStatus = {
    agent: "codex",
    state: "ready",
    path: null,
    version: null,
    account: null,
    fix: null,
    message: null,
    models: null,
  };
  const file = await resolveCodex(opts.override, host);
  if (!file) {
    return {
      ...status,
      state: "not-found",
      fix: opts.override ? null : INSTALL_COMMAND,
      message: notFound(opts.override),
    };
  }
  status.path = file;
  try {
    const v = await run(commandSpec(file, ["--version"], host), 15_000);
    if (v.code !== 0) throw new Error(firstLine(v.output) || `exit ${v.code}`);
    status.version = v.output.match(/\d+\.\d+\.\d+[\w.+-]*/)?.[0] ?? (firstLine(v.output) || null);
  } catch (err) {
    return { ...status, state: "error", message: `Codex didn't start: ${messageOf(err)}` };
  }
  try {
    const login = await run(commandSpec(file, ["login", "status"], host), 15_000);
    const server = await askServer(commandSpec(file, ["app-server"], host), opts.cwd ?? homedir());
    status.models = server.models;
    if (/not logged in/i.test(login.output)) {
      // A model provider of the user's own (a local model, a company gateway) needs no sign-in.
      if (!server.needsSignIn) return status;
      return { ...status, state: "signed-out", fix: LOGIN_COMMAND, message: "Codex isn't signed in." };
    }
    // Anything else is Codex's own problem, such as a mistake in its config.toml; its last line says what.
    if (login.code !== 0) throw new Error(lastLine(login.output) || `exit ${login.code}`);
    status.account = /chatgpt/i.test(login.output) ? "ChatGPT" : /api key/i.test(login.output) ? "API key" : null;
  } catch (err) {
    return { ...status, state: "error", message: `Couldn't check the Codex sign-in: ${messageOf(err)}` };
  }
  return status;
}

/**
 * Asks Codex itself what `codex login status` does not say: whether the model provider it is set
 * to use needs its sign-in, and which models there are.
 */
async function askServer(spec: CommandSpec, cwd: string): Promise<{ needsSignIn: boolean; models: ModelCatalog | null }> {
  const answer = withServer(spec, cwd, async (rpc) => {
    const [account, models] = await Promise.all([rpc.request<{ requiresOpenaiAuth?: unknown }>("account/read", {}, 15_000), readModels(rpc, cwd)]);
    return { needsSignIn: account.requiresOpenaiAuth !== false, models };
  });
  return answer.catch(() => ({ needsSignIn: true, models: null }));
}

/** How much of the plan is used, asked of a Codex of its own, as no task may be running. */
export async function askUsage(spec: CommandSpec, cwd: string): Promise<UsageReport> {
  return withServer(spec, cwd, (rpc) => readUsage(rpc, 20_000)).catch((err: unknown) => ({ state: "failed", message: messageOf(err) }));
}

/** Starts a Codex for a few questions, and ends it again. */
async function withServer<T>(spec: CommandSpec, cwd: string, ask: (rpc: JsonRpcConnection) => Promise<T>): Promise<T> {
  const child = spawnCommand(spec, cwd);
  child.once("error", () => undefined);
  if (!child.stdout || !child.stdin) throw new Error("Codex started without its pipes.");
  const rpc = new JsonRpcConnection(child.stdout, child.stdin);
  child.once("exit", () => rpc.close(new Error("Codex exited.")));
  child.stderr?.resume();
  try {
    await rpc.request("initialize", { clientInfo: { name: CLIENT_NAME, title: null, version: "0.0.0" }, capabilities: null }, 15_000);
    rpc.notify("initialized");
    return await ask(rpc);
  } finally {
    child.stdin.end();
    killTree(child);
  }
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";
}

function lastLine(text: string): string {
  return firstLine(text.split(/\r?\n/).reverse().join("\n"));
}
