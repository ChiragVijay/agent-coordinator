import { realpath } from "node:fs/promises";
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

/**
 * The oldest Codex this works with. 0.129 to 0.150 refuse `excludeTurns` when a conversation is
 * resumed, so an agent would forget it without a word. Those before that count usage twice after a
 * resume, and the oldest cannot be told who answers questions.
 */
export const MIN_VERSION = "0.151.0";
/** From here on Codex has an `update` command, which works for what its own installer put there. */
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
 * package managers are told apart here because `codex update` does not know them all: it gives up, or
 * installs a second Codex beside the first. Null when nothing says how.
 */
export function updateCommand(file: string, version: string): string | null {
  const at = file.replaceAll("\\", "/").toLowerCase();
  if (/\/\.?pnpm\//.test(at)) return "pnpm add -g @openai/codex@latest";
  if (at.includes("/.bun/")) return "bun install -g @openai/codex@latest";
  if (at.includes("/caskroom/")) return "brew upgrade --cask codex";
  if (at.includes("/yarn/")) return "yarn global add @openai/codex@latest";
  if (at.includes("/winget/")) return "winget upgrade OpenAI.Codex";
  if (at.includes("/scoop/")) return "scoop update codex";
  // On Windows npm puts a .cmd file on PATH, and nothing there links to the package.
  if (at.includes("/node_modules/") || at.endsWith(".cmd")) return `${INSTALL_COMMAND}@latest`;
  // Where Codex's own installer puts it, on every system and on Windows.
  const own = at.includes("/packages/standalone/") || at.includes("/programs/openai/codex/");
  return own && !older(version, HAS_UPDATE) ? "codex update" : null;
}

/** What `codex --version` says. Throws when it does not run. */
async function readVersion(file: string, host: Platform, run: typeof runCommand): Promise<string | null> {
  const v = await run(commandSpec(file, ["--version"], host), 15_000);
  if (v.code !== 0) throw new Error(firstLine(v.output) || `exit ${v.code}`);
  // By name: a wrapper around it can print a version of its own first.
  return v.output.match(/codex-cli (\d+\.\d+\.\d+[\w.+-]*)/)?.[1] ?? (firstLine(v.output) || null);
}

/** What is wrong with a Codex this old and what to do about it. Null when it is new enough. */
async function outdated(file: string, version: string | null, override: string | null): Promise<Pick<AgentStatus, "message" | "fix"> | null> {
  if (!tooOld(version)) return null;
  const message = `Codex ${version} is too old. Agent Coordinator needs ${MIN_VERSION} or newer.`;
  // A command would update the Codex on PATH, which can be another one than the setting names.
  if (override) return { fix: null, message: `${message} Update the one at ${file}, or fix the path in the agentCoordinator.codex.path setting.` };
  const fix = updateCommand(await realpath(file).catch(() => file), version);
  return { fix, message: fix ? message : `${message} Update it the way you installed it.` };
}

/** Why this Codex must not go on with an earlier conversation, which it would forget. Null when it can. */
export async function cannotResume(file: string, override: string | null, host: Platform = hostPlatform): Promise<string | null> {
  // One that does not run says so better itself, when it is started.
  const version = await readVersion(file, host, runCommand).catch(() => null);
  const old = await outdated(file, version, override);
  return old && `${old.message}${old.fix ? ` Run "${old.fix}" in a terminal, then send your message again.` : ""}`;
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
    status.version = await readVersion(file, host, run);
  } catch (err) {
    return { ...status, state: "error", message: `Codex didn't start: ${messageOf(err)}` };
  }
  const old = await outdated(file, status.version, opts.override);
  if (old) return { ...status, ...old, state: "outdated" };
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
