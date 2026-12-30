import type { AgentStatus } from "@agent-coordinator/core";
import type { AgentAdapter, AgentSession, StartOptions } from "@agent-coordinator/core/node";
import { commandSpec, hostPlatform, type Platform } from "./command";
import { cannotResume, detectCodex, notFound, resolveCodex } from "./detect";
import { CodexSession } from "./session";

export interface CodexAdapterOptions {
  /** The `agentCoordinator.codex.path` setting, read each time so changes apply without a reload. */
  override(): string | null;
  /** The open folder, whose Codex settings count when the models are listed. */
  cwd?(): string | undefined;
  clientVersion: string;
  log?: (line: string) => void;
  host?: Platform;
}

/** Runs Codex through `codex app-server`, one process per thread. */
export class CodexAdapter implements AgentAdapter {
  readonly id = "codex" as const;

  constructor(private readonly opts: CodexAdapterOptions) {}

  detect(): Promise<AgentStatus> {
    return detectCodex({ override: this.opts.override(), cwd: this.opts.cwd?.(), ...(this.opts.host ? { host: this.opts.host } : {}) });
  }

  async start(options: StartOptions): Promise<AgentSession> {
    const host = this.opts.host ?? hostPlatform;
    const override = this.opts.override();
    const file = await resolveCodex(override, host);
    if (!file) throw new Error(override ? notFound(override) : `${notFound(null)} Install it, then rescan agents.`);
    // Checked here too: a message can come before Codex was looked for, or have waited in the queue.
    const why = options.resumeSessionId ? await cannotResume(file, override, host) : null;
    if (why) throw new Error(why);
    return CodexSession.start(commandSpec(file, ["app-server"], host), {
      ...options,
      clientVersion: this.opts.clientVersion,
      ...(this.opts.log ? { log: this.opts.log } : {}),
    });
  }
}
