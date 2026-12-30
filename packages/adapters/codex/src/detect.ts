import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { type AgentStatus, messageOf, type ModelCatalog } from "@agent-coordinator/core";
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

export const INSTALL_COMMAND = "npm install -g @openai/codex";
export const LOGIN_COMMAND = "codex login";

/**
 * The oldest Codex this works with. 0.126 to 0.150 refuse `excludeTurns` when a conversation is
 * resumed, so an agent would forget it without a word. Those before that count usage twice after a
 * resume, and the oldest cannot be told who answers questions.
 */
export const MIN_VERSION = "0.151.0";
/** From here on Codex has an `update` command, which knows how it was installed. */
const HAS_UPDATE = "0.128.0";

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

/** Whether `version` came before `other`. A pre-release counts as its release, so nobody on one is held up. */
function older(version: string, other: string): boolean {
  const [a, b] = [version, other].map((v) => v.split(/[.+-]/, 3).map(Number)) as [number[], number[]];
  const at = a.findIndex((n, i) => n !== b[i]);
  return at >= 0 && a[at]! < b[at]!;
}

/** False also when Codex does not say its version: one built from source reports 0.0.0. */
const tooOld = (version: string | null): version is string => !!version && /^\d+\.\d+\.\d+/.test(version) && !version.startsWith("0.0.0") && older(version, MIN_VERSION);

/**
 * The command that updates the Codex at `file` (with links followed), by what installed it. The
 * package managers are told apart here because older versions of `codex update` do not know them
 * all, and would install a second Codex beside the first. Null when nothing says how.
 */
export function updateCommand(file: string, version: string): string | null {
  const at = file.replaceAll("\\", "/").toLowerCase();
  if (/\/\.?pnpm\//.test(at)) return "pnpm add -g @openai/codex@latest";
  if (at.includes("/.bun/")) return "bun install -g @openai/codex@latest";
  if (at.includes("/caskroom/")) return "brew upgrade --cask codex";
  // On Windows npm puts a .cmd file on PATH, and nothing there links to the package.
  if (at.includes("/node_modules/") || at.endsWith(".cmd")) return `${INSTALL_COMMAND}@latest`;
  return older(version, HAS_UPDATE) ? null : "codex update";
}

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
  if (tooOld(status.version)) {
    const message = `Codex ${status.version} is too old. Agent Coordinator needs ${MIN_VERSION} or newer.`;
    // A command would update the Codex on PATH, which can be another one than the setting names.
    if (opts.override) return { ...status, state: "outdated", message: `${message} Update the one at ${file}, or fix the path in the agentCoordinator.codex.path setting.` };
    const fix = updateCommand(await realpath(file).catch(() => file), status.version);
    return { ...status, state: "outdated", fix, message: fix ? message : `${message} Update it the way you installed it.` };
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
  const unknown = { needsSignIn: true, models: null };
  const child = spawnCommand(spec, cwd);
  child.once("error", () => undefined);
  if (!child.stdout || !child.stdin) return unknown;
  const rpc = new JsonRpcConnection(child.stdout, child.stdin);
  child.once("exit", () => rpc.close(new Error("Codex exited.")));
  child.stderr?.resume();
  try {
    await rpc.request("initialize", { clientInfo: { name: CLIENT_NAME, title: null, version: "0.0.0" }, capabilities: null }, 15_000);
    rpc.notify("initialized");
    const [account, models] = await Promise.all([rpc.request<{ requiresOpenaiAuth?: unknown }>("account/read", {}, 15_000), readModels(rpc, cwd)]);
    return { needsSignIn: account.requiresOpenaiAuth !== false, models };
  } catch {
    return unknown;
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
