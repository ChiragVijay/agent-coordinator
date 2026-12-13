import type { AgentStatus } from "@agent-coordinator/core";
import type { AgentAdapter, AgentSession, StartOptions } from "@agent-coordinator/core/node";
import { commandSpec, hostPlatform, type Platform } from "./command";
import { detectCodex, resolveCodex } from "./detect";
import { CodexSession } from "./session";

export { commandSpec, findOnPath, killTree, runCommand, type CommandSpec, type Platform } from "./command";
export { detectCodex, INSTALL_COMMAND, LOGIN_COMMAND, resolveCodex } from "./detect";
export { itemEvent, usage } from "./map";
export { JsonRpcConnection, RpcError } from "./rpc";
export { APPROVAL_POLICY, CLIENT_NAME, CodexSession, SANDBOX } from "./session";

export interface CodexAdapterOptions {
  /** The `agentCoordinator.codex.path` setting, read each time so changes apply without a reload. */
  override(): string | null;
  clientVersion: string;
  log?: (line: string) => void;
  host?: Platform;
}

/** Runs Codex through `codex app-server`, one process per thread. */
export class CodexAdapter implements AgentAdapter {
  readonly id = "codex" as const;

  constructor(private readonly opts: CodexAdapterOptions) {}

  detect(): Promise<AgentStatus> {
    return detectCodex({ override: this.opts.override(), ...(this.opts.host ? { host: this.opts.host } : {}) });
  }

  async start(options: StartOptions): Promise<AgentSession> {
    const host = this.opts.host ?? hostPlatform;
    const file = await resolveCodex(this.opts.override(), host);
    if (!file) throw new Error("Codex isn't installed, or isn't on your PATH. Install it, then rescan agents.");
    return CodexSession.start(commandSpec(file, ["app-server"], host), {
      ...options,
      clientVersion: this.opts.clientVersion,
      ...(this.opts.log ? { log: this.opts.log } : {}),
    });
  }
}
