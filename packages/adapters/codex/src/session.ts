import type { ChildProcess } from "node:child_process";
import type { AgentEvent, ApprovalDecision } from "@agent-coordinator/core";
import type { AgentSession, StartOptions } from "@agent-coordinator/core/node";
import { type CommandSpec, killTree, spawnCommand } from "./command";
import { before, type CodexItem, type CodexTokens, type CodexTokenUsage, insideOnDisk, itemActivity, itemEvent, usage } from "./map";
import { JsonRpcConnection, type RpcId } from "./rpc";

/** Sent as `clientInfo.name`, so Codex can tell which client a session came from. */
export const CLIENT_NAME = "agent-coordinator";

/**
 * Commands always ask first ("untrusted" runs only Codex's own short list of read-only
 * commands without asking). Edits are allowed, but the sandbox keeps them inside the worktree.
 */
export const APPROVAL_POLICY = "untrusted";
export const SANDBOX = "workspace-write";
/** For a session that may only read: the sandbox stops every write, and nothing asks to get around it. */
const READ_ONLY = { approvalPolicy: "never", sandbox: "read-only" };

const START_TIMEOUT = 60_000;
/** How long another window gets to let go of the conversation before a new one is started. */
const RELEASE_TIMEOUT = 5_000;
const STDERR_LINES = 40;

/** What `thread/start` and `thread/resume` answer, as far as it is used here. */
interface OpenedThread {
  thread: { id: string };
  sandbox?: { type?: string } | null;
}

export interface SessionOptions extends StartOptions {
  clientVersion: string;
  log?: (line: string) => void;
}

/**
 * One `codex app-server` process serving one thread. It starts (or resumes) a Codex thread in
 * the worktree, then carries one turn at a time.
 */
export class CodexSession implements AgentSession {
  sessionId = "";
  resumed = false;

  private readonly rpc: JsonRpcConnection;
  private readonly stderr: string[] = [];
  /** Approval requests waiting for an answer: our request id to Codex's JSON-RPC id. */
  private readonly approvals = new Map<string, RpcId>();
  private readonly fileChanges = new Map<string, string[]>();
  private readonly startedTurns = new Set<string>();
  private readonly finishedTurns = new Set<string>();
  /** Set when a turn starts with no usage seen yet (a new or resumed process): see the usage handler. */
  private baselinePending = false;
  private turnId: string | null = null;
  private usage: CodexTokenUsage | null = null;
  private usageAtTurnStart: CodexTokens | null = null;
  private disposing = false;
  private exited = false;
  private nextApproval = 1;
  /** The instructions the agent was last given. Null after a resume: it may have older ones by then. */
  private told: string | null = null;
  private readonly limits: { approvalPolicy: string; sandbox: string };

  private constructor(
    private readonly child: ChildProcess,
    private readonly opts: SessionOptions,
  ) {
    if (!child.stdout || !child.stdin || !child.stderr) throw new Error("Codex started without its pipes.");
    this.limits = opts.readOnly ? READ_ONLY : { approvalPolicy: APPROVAL_POLICY, sandbox: SANDBOX };
    this.rpc = new JsonRpcConnection(child.stdout, child.stdin);
    this.rpc.onNotification = (m, p) => this.onNotification(m, p as Record<string, unknown>);
    this.rpc.onRequest = (id, m, p) => this.onRequest(id, m, p as Record<string, unknown>);
    this.rpc.onJunk = (line) => opts.log?.(`codex: ${line}`);
    child.stderr.setEncoding("utf8");
    let partial = "";
    child.stderr.on("data", (chunk: string) => {
      const lines = (partial + chunk).split(/\r?\n/);
      partial = lines.pop() ?? "";
      for (const l of lines) this.keepStderr(l);
    });
    child.on("exit", (code, signal) => {
      if (partial) this.keepStderr(partial);
      this.onExit(code, signal);
    });
  }

  static async start(spec: CommandSpec, opts: SessionOptions): Promise<CodexSession> {
    const child = spawnCommand(spec, opts.cwd);
    const spawned = new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      child.once("error", (err) => reject(new Error(`Codex did not start: ${err.message}`)));
    });
    await spawned;
    const session = new CodexSession(child, opts);
    try {
      await session.handshake();
    } catch (err) {
      await session.dispose();
      const why = session.lastStderr();
      throw new Error(`${err instanceof Error ? err.message : String(err)}${why ? ` (${why})` : ""}`);
    }
    return session;
  }

  private async handshake(): Promise<void> {
    await this.rpc.request(
      "initialize",
      {
        clientInfo: { name: CLIENT_NAME, title: "Agent Coordinator", version: this.opts.clientVersion },
        capabilities: { experimentalApi: false },
      },
      START_TIMEOUT,
    );
    this.rpc.notify("initialized");
    const settings = { cwd: this.opts.cwd, ...this.limits };
    if (this.opts.resumeSessionId) {
      try {
        this.opened(await this.resume({ threadId: this.opts.resumeSessionId, ...settings }));
        this.resumed = true;
        return;
      } catch (err) {
        if (this.rpc.closed) throw err;
        this.opts.log?.(`codex: could not resume ${this.opts.resumeSessionId}, starting fresh: ${String(err)}`);
      }
    }
    const instructions = await this.opts.instructions?.();
    const developerInstructions = instructions && [await this.ownInstructions(), instructions].filter(Boolean).join("\n\n");
    this.opened(
      await this.rpc.request<OpenedThread>(
        "thread/start",
        { ...settings, ...(developerInstructions ? { developerInstructions } : {}) },
        START_TIMEOUT,
      ),
    );
    this.told = instructions ?? null;
  }

  /**
   * Codex lets one process at a time have a conversation open. Another window that had the last
   * turn closes its own when it sees this one's message, a moment after the first try here.
   */
  private async resume(params: object): Promise<OpenedThread> {
    for (const until = Date.now() + RELEASE_TIMEOUT; ; ) {
      try {
        return await this.rpc.request<OpenedThread>("thread/resume", params, START_TIMEOUT);
      } catch (err) {
        if (this.rpc.closed || Date.now() > until || !/active writer/i.test(String(err))) throw err;
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  }

  /**
   * Codex says which sandbox it will really use, which can differ from what was asked for. A
   * session that may only read asks for nothing, so without its sandbox nothing would hold it.
   */
  private opened(r: OpenedThread): void {
    if (this.opts.readOnly && r.sandbox?.type !== "readOnly") {
      throw new Error("Codex did not confirm that it can only read here, so it was not started.");
    }
    this.sessionId = r.thread.id;
  }

  /** The `developer_instructions` in the user's Codex config, which the ones sent at the start would replace. */
  private async ownInstructions(): Promise<string | null> {
    const read = this.rpc.request<{ config?: { developer_instructions?: string | null } }>(
      "config/read",
      { cwd: this.opts.cwd, includeLayers: false },
      START_TIMEOUT,
    );
    return (await read.catch(() => null))?.config?.developer_instructions ?? null;
  }

  async send(text: string): Promise<void> {
    if (this.turnId) throw new Error("Codex is still working on the last message.");
    this.usageAtTurnStart = this.usage?.total ?? null;
    this.baselinePending = this.usage === null;
    // Codex takes instructions only when a session starts and ignores new ones on resume, so what
    // changed since is told along with the message.
    const instructions = (await this.opts.instructions?.()) ?? this.told;
    const parts = instructions && instructions !== this.told ? [instructions, text] : [text];
    const r = await this.rpc.request<{ turn: { id: string } }>(
      "turn/start",
      {
        threadId: this.sessionId,
        input: parts.map((part) => ({ type: "text", text: part, text_elements: [] })),
        cwd: this.opts.cwd,
        approvalPolicy: this.limits.approvalPolicy,
      },
      START_TIMEOUT,
    );
    this.told = instructions;
    // A turn that fails at once can report turn/completed before this reply arrives.
    if (!this.finishedTurns.has(r.turn.id)) this.turnStarted(r.turn.id);
  }

  respond(requestId: string, decision: ApprovalDecision): boolean {
    const rpcId = this.approvals.get(requestId);
    if (rpcId === undefined || this.rpc.closed) return false;
    this.approvals.delete(requestId);
    const answer = decision === "allow" ? "accept" : decision === "allow-always" ? "acceptForSession" : "decline";
    this.rpc.respond(rpcId, { decision: answer });
    return true;
  }

  async interrupt(): Promise<void> {
    if (!this.turnId) return;
    await this.rpc.request("turn/interrupt", { threadId: this.sessionId, turnId: this.turnId }, START_TIMEOUT);
  }

  async dispose(): Promise<void> {
    if (this.disposing) return;
    this.disposing = true;
    this.rpc.close(new Error("The session was closed."));
    if (this.exited) return;
    const exited = new Promise<void>((resolve) => this.child.once("exit", () => resolve()));
    // app-server exits when its input closes; force it only if it does not.
    this.child.stdin?.end();
    const timer = setTimeout(() => killTree(this.child), 3000);
    await exited;
    clearTimeout(timer);
  }

  private emit(event: AgentEvent): void {
    if (!this.disposing) this.opts.listener.event(event);
  }

  private turnStarted(turnId: string): void {
    this.turnId = turnId;
    if (this.startedTurns.has(turnId)) return;
    this.startedTurns.add(turnId);
    this.emit({ type: "turn-started", payload: { turnId } });
  }

  private onNotification(method: string, p: Record<string, unknown>): void {
    if (typeof p?.threadId === "string" && this.sessionId && p.threadId !== this.sessionId) return;
    const listener = this.opts.listener;
    switch (method) {
      case "turn/started": {
        const turn = p.turn as { id?: string } | undefined;
        if (turn?.id) this.turnStarted(turn.id);
        return;
      }
      case "item/started": {
        const item = p.item as CodexItem | undefined;
        if (!item) return;
        if (item.type === "fileChange") {
          // A move writes to its destination too, so both ends have to be in the worktree.
          const paths = (item.changes ?? []).flatMap((c) => (c.kind.move_path ? [c.path, c.kind.move_path] : [c.path]));
          this.fileChanges.set(item.id, paths);
        }
        const activity = itemActivity(item);
        if (activity && !this.disposing) listener.activity(activity);
        return;
      }
      case "item/agentMessage/delta":
        if (typeof p.itemId === "string" && typeof p.delta === "string" && !this.disposing) listener.delta(p.itemId, p.delta);
        return;
      case "item/completed": {
        const item = p.item as CodexItem | undefined;
        if (!item) return;
        this.fileChanges.delete(item.id);
        // Codex shortened its record of the session, which can cost it what it was told on the way.
        if (item.type === "contextCompaction") this.told = null;
        const event = itemEvent(item, this.opts.cwd);
        if (event) this.emit(event);
        if (!this.disposing) listener.activity(null);
        return;
      }
      case "thread/tokenUsage/updated": {
        const u = p.tokenUsage as CodexTokenUsage | undefined;
        if (!u) return;
        // After a restart the totals include earlier turns: what came before this turn's first
        // request is the total less that request.
        if (this.baselinePending) {
          this.usageAtTurnStart = before(u);
          this.baselinePending = false;
        }
        this.usage = u;
        return;
      }
      case "turn/completed": {
        const turn = (p.turn ?? {}) as { id?: string; status?: string; error?: { message?: string } | null };
        if (this.usage) {
          this.emit({ type: "usage", payload: { turnId: turn.id ?? "", usage: usage(this.usage, this.usageAtTurnStart) } });
        }
        const status = turn.status === "failed" ? "failed" : turn.status === "interrupted" ? "interrupted" : "completed";
        this.emit({
          type: "turn-complete",
          payload: { turnId: turn.id ?? this.turnId, status, error: turn.error?.message ?? null },
        });
        if (turn.id) this.finishedTurns.add(turn.id);
        this.turnId = null;
        this.baselinePending = false;
        this.approvals.clear();
        if (!this.disposing) listener.activity(null);
        return;
      }
      case "error": {
        const e = p as { error?: { message?: string }; willRetry?: boolean };
        if (!e.willRetry && e.error?.message) this.emit({ type: "error", payload: { message: e.error.message, detail: null } });
        return;
      }
      default:
        return;
    }
  }

  private onRequest(id: RpcId, method: string, p: Record<string, unknown>): void {
    if (this.opts.readOnly && /^item\/(commandExecution|fileChange)\/requestApproval$/.test(method)) {
      this.rpc.respond(id, { decision: "decline" });
      return;
    }
    switch (method) {
      case "item/commandExecution/requestApproval": {
        const requestId = this.approvalId();
        this.approvals.set(requestId, id);
        this.emit({
          type: "approval-request",
          payload: {
            requestId,
            kind: "command",
            title: typeof p.command === "string" && p.command ? p.command : "a command",
            cwd: typeof p.cwd === "string" ? p.cwd : null,
            reason: typeof p.reason === "string" && p.reason ? p.reason : null,
          },
        });
        return;
      }
      case "item/fileChange/requestApproval": {
        const paths = typeof p.itemId === "string" ? this.fileChanges.get(p.itemId) : undefined;
        const grantRoot = typeof p.grantRoot === "string" && p.grantRoot ? p.grantRoot : null;
        // Edits inside the worktree apply directly; anything else is the user's call.
        if (!grantRoot && paths?.length && paths.every((f) => insideOnDisk(this.opts.cwd, f))) {
          this.rpc.respond(id, { decision: "accept" });
          return;
        }
        const requestId = this.approvalId();
        this.approvals.set(requestId, id);
        this.emit({
          type: "approval-request",
          payload: {
            requestId,
            kind: "file-change",
            title: grantRoot ? `Write files under ${grantRoot}` : `Edit ${paths?.length ? paths.join(", ") : "files"} outside the worktree`,
            cwd: null,
            reason: typeof p.reason === "string" && p.reason ? p.reason : null,
          },
        });
        return;
      }
      default:
        // Questions this client cannot show yet (user input, extra permissions) are turned down.
        this.rpc.respondError(id, -32601, `${CLIENT_NAME} does not support ${method}`);
    }
  }

  private approvalId(): string {
    return `${this.turnId ?? "turn"}:${this.nextApproval++}`;
  }

  private keepStderr(line: string): void {
    if (!line.trim()) return;
    this.stderr.push(line);
    if (this.stderr.length > STDERR_LINES) this.stderr.shift();
    this.opts.log?.(`codex stderr: ${line}`);
  }

  private lastStderr(): string {
    for (let i = this.stderr.length - 1; i >= 0; i--) {
      const l = this.stderr[i]?.trim();
      if (l) return l;
    }
    return "";
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.exited = true;
    this.rpc.close(new Error("Codex exited."));
    if (this.disposing) return;
    const how = signal ? `signal ${signal}` : `exit ${code ?? "?"}`;
    const during = this.turnId !== null;
    this.opts.listener.event({
      type: "error",
      payload: {
        message: during
          ? `Codex stopped (${how}) during the turn. Your worktree and its changes are untouched.`
          : `Codex stopped (${how}).`,
        detail: this.lastStderr() || null,
      },
    });
    if (during) {
      this.opts.listener.event({
        type: "turn-complete",
        payload: { turnId: this.turnId, status: "failed", error: `Codex stopped (${how}).` },
      });
    }
    this.turnId = null;
    this.approvals.clear();
    this.opts.listener.activity(null);
    this.opts.listener.closed();
  }
}
