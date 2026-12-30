import { homedir } from "node:os";
import { type AgentStatus, messageOf, type UsageReport } from "@agent-coordinator/core";
import type { AgentAdapter, AgentSession, StartOptions } from "@agent-coordinator/core/node";
import { commandSpec, hostPlatform, type Platform } from "./command";
import { askUsage, cannotResume, detectCodex, notFound, resolveCodex } from "./detect";
import { CodexSession } from "./session";
import { updateUsage } from "./usage";

export interface CodexAdapterOptions {
  /** The `agentCoordinator.codex.path` setting, read each time so changes apply without a reload. */
  override(): string | null;
  /** The open folder, whose Codex settings count when the models are listed. */
  cwd?(): string | undefined;
  clientVersion: string;
  log?: (line: string) => void;
  host?: Platform;
  /** A session heard more about the plan. */
  usageChanged?(): void;
}

/** Runs Codex through `codex app-server`, one process per thread. */
export class CodexAdapter implements AgentAdapter {
  readonly id = "codex" as const;

  /** What is known about the plan. Null until someone asked, or a session heard of it. */
  usage: UsageReport | null = null;

  constructor(private readonly opts: CodexAdapterOptions) {}

  detect(): Promise<AgentStatus> {
    return detectCodex({ override: this.opts.override(), cwd: this.opts.cwd?.(), ...(this.opts.host ? { host: this.opts.host } : {}) });
  }

  /** Asks how much of the plan is used. When that fails, what was known before stays. */
  async readUsage(): Promise<void> {
    const host = this.opts.host ?? hostPlatform;
    const file = await resolveCodex(this.opts.override(), host);
    let now: UsageReport;
    try {
      now = file ? await askUsage(commandSpec(file, ["app-server"], host), this.opts.cwd?.() ?? homedir()) : { state: "failed", message: notFound(this.opts.override()) };
    } catch (err) {
      now = { state: "failed", message: messageOf(err) };
    }
    if (now.state === "failed") this.opts.log?.(`codex: could not read the usage: ${now.message}`);
    if (now.state !== "failed" || this.usage?.state !== "plan") this.usage = now;
    this.opts.usageChanged?.();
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
      limits: (limits) => {
        const now = updateUsage(this.usage, limits);
        if (now === this.usage) return;
        this.usage = now;
        this.opts.usageChanged?.();
      },
      ...(this.opts.log ? { log: this.opts.log } : {}),
    });
  }
}
