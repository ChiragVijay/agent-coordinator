import type { AgentStatus } from "@agent-coordinator/core";
import { type CommandSpec, commandSpec, findOnPath, hostPlatform, type Platform, runCommand, type RunResult } from "./command";

export const INSTALL_COMMAND = "npm install -g @openai/codex";
export const LOGIN_COMMAND = "codex login";

export interface DetectOptions {
  /** A path set in the settings; used instead of searching PATH. */
  override: string | null;
  host?: Platform;
  run?: (spec: CommandSpec, timeoutMs: number) => Promise<RunResult>;
}

/** Finds the codex executable: the override when set, otherwise the first one on PATH. */
export async function resolveCodex(override: string | null, host: Platform = hostPlatform): Promise<string | null> {
  if (override) return (await host.isExecutable(override)) ? override : null;
  return findOnPath("codex", host);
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
  };
  const file = await resolveCodex(opts.override, host);
  if (!file) {
    return {
      ...status,
      state: "not-found",
      fix: opts.override ? null : INSTALL_COMMAND,
      message: opts.override
        ? `Nothing runnable at ${opts.override}. Fix the path in the agentCoordinator.codex.path setting.`
        : "Codex isn't installed, or isn't on your PATH.",
    };
  }
  status.path = file;
  try {
    const v = await run(commandSpec(file, ["--version"], host), 15_000);
    if (v.code !== 0) throw new Error(firstLine(v.output) || `exit ${v.code}`);
    status.version = v.output.match(/\d+\.\d+\.\d+[\w.+-]*/)?.[0] ?? (firstLine(v.output) || null);
  } catch (err) {
    return { ...status, state: "error", message: `Codex didn't start: ${err instanceof Error ? err.message : String(err)}` };
  }
  try {
    const login = await run(commandSpec(file, ["login", "status"], host), 15_000);
    if (login.code !== 0 || /not logged in/i.test(login.output)) {
      return { ...status, state: "signed-out", fix: LOGIN_COMMAND, message: "Codex isn't signed in." };
    }
    status.account = /chatgpt/i.test(login.output) ? "ChatGPT" : /api key/i.test(login.output) ? "API key" : null;
  } catch (err) {
    return { ...status, state: "error", message: `Couldn't check the Codex sign-in: ${err instanceof Error ? err.message : String(err)}` };
  }
  return status;
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";
}
