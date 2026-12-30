import type { ChildProcess } from "node:child_process";
import { type AgentEvent, type ApprovalDecision, messageOf, type ModelChoice, NO_CHOICE, resolveModel } from "@agent-coordinator/core";
import type { AgentSession, StartOptions } from "@agent-coordinator/core/node";
import { type CommandSpec, killTree, spawnCommand } from "./command";
import {
  before,
  type CodexItem,
  type CodexTokens,
  type CodexTokenUsage,
  insideOnDisk,
  itemActivity,
  itemEvent,
  ordinaryEdit,
  relative,
  script,
  usage,
} from "./map";
import { readModels } from "./models";
import { JsonRpcConnection, RpcError, type RpcId } from "./rpc";
import { type CodexRateLimits, planLimit } from "./usage";

/** Sent as `clientInfo.name`, so Codex can tell which client a session came from. */
export const CLIENT_NAME = "agent-coordinator";

/**
 * Commands run without a question, inside Codex's sandbox: they can write only in the thread's folder
 * (and the system's temp folder) and have no network. Codex asks before anything runs outside
 * the sandbox, before a forced delete, and before an edit outside that folder.
 */
export const APPROVAL_POLICY = "on-request";
/** Asks before every command. Used when Codex does not confirm the sandbox. */
export const CAUTIOUS_POLICY = "untrusted";
export const SANDBOX = "workspace-write";
/** For a session that may only read: the sandbox stops every write, and nothing asks to get around it. */
const READ_ONLY = { approvalPolicy: "never", sandbox: "read-only" };
/** Questions go to the user. Left out, Codex may have a model of its own answer them instead. */
const REVIEWER = "user";

/** The worktree's git data is outside the sandbox, so a commit the user did not ask for only fails and asks. */
const GIT_NOTE =
  "You are working in a git worktree of your own. Leave your changes uncommitted unless the user asks for a commit: they are committed for you when the user merges this work.";
const FOLDER_NOTE =
  "You are working in the user's own folder, which may hold changes of theirs. Keep those, change only what the task needs, and leave your changes uncommitted unless the user asks for a commit.";
const READ_NOTE = "You can read the files here but not change them, and commands that write will fail. Say what you found in your last message.";

const START_TIMEOUT = 60_000;
/** How long to wait for another window to let go of the conversation. */
const RELEASE_TIMEOUT = 15_000;
const STDERR_LINES = 40;

class InUse extends Error {
  constructor() {
    super("This conversation is still open in another window or in Codex itself. Close it there, then send your message again.");
  }
}

/** Codex's notifications this client does nothing with that are frequent or large; Codex leaves them out. */
const UNUSED = [
  "item/commandExecution/outputDelta",
  "item/fileChange/outputDelta",
  "item/fileChange/patchUpdated",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/summaryPartAdded",
  "item/reasoning/textDelta",
  "item/plan/delta",
  "turn/diff/updated",
];

/** What `thread/start` and `thread/resume` answer, as far as it is used here. */
interface OpenedThread {
  thread: { id: string };
  sandbox?: { type?: string } | null;
  approvalsReviewer?: string | null;
}

/** A question Codex is waiting on, and how to put the user's answer in its terms. */
interface Question {
  id: RpcId;
  /** The item it is about, which runs once allowed. */
  item?: CodexItem | undefined;
  reply(decision: ApprovalDecision): unknown;
}

const decided = (d: ApprovalDecision) => ({ decision: d === "allow" ? "accept" : d === "allow-always" ? "acceptForSession" : "decline" });
/** A question about an MCP tool arrives as a form with nothing to fill in. */
const toolDecided = (d: ApprovalDecision) => ({
  action: d === "deny" ? "decline" : "accept",
  content: null,
  _meta: d === "allow-always" ? { persist: "session" } : null,
});

export interface SessionOptions extends StartOptions {
  clientVersion: string;
  log?: (line: string) => void;
  /** What Codex heard about the plan along with an answer. */
  limits?: (limits: CodexRateLimits) => void;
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
  /** Questions waiting for an answer, by our own request id. */
  private readonly approvals = new Map<string, Question>();
  /** Items under way: the files an edit is about to touch, and the commands still running. */
  private readonly open = new Map<string, CodexItem>();
  private readonly startedTurns = new Set<string>();
  private readonly finishedTurns = new Set<string>();
  /** Set when a turn starts with no usage seen yet (a new or resumed process): see the usage handler. */
  private baselinePending = false;
  private turnId: string | null = null;
  private usage: CodexTokenUsage | null = null;
  private usageAtTurnStart: CodexTokens | null = null;
  private policy: string = APPROVAL_POLICY;
  /** The instructions the agent was last given. Null after a resume: it may have older ones by then. */
  private told: string | null = null;
  /** A model was named in this conversation. Codex stays with it, so going back to the default has to name that one. */
  private named = false;
  /** The turn's own error, kept for when the turn ends: that is where it is shown. */
  private turnError: string | null = null;
  /** Codex's code for that error. */
  private turnErrorCode: unknown = null;
  /** What this turn heard about the plan. When the turn ends for want of more, this says until when. */
  private limits: CodexRateLimits | null = null;
  /** The model that was chosen for the turn. Null is Codex's default. */
  private chosen: string | null = null;
  private interrupting = false;
  private disposing: Promise<void> | null = null;
  private exited = false;
  private nextApproval = 1;

  private constructor(
    private readonly child: ChildProcess,
    private readonly opts: SessionOptions,
  ) {
    if (!child.stdout || !child.stdin || !child.stderr) throw new Error("Codex started without its pipes.");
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
      throw new Error(`${messageOf(err)}${why ? ` (${why})` : ""}`);
    }
    return session;
  }

  private async handshake(): Promise<void> {
    await this.rpc.request(
      "initialize",
      {
        clientInfo: { name: CLIENT_NAME, title: "Agent Coordinator", version: this.opts.clientVersion },
        capabilities: { experimentalApi: false, optOutNotificationMethods: UNUSED },
      },
      START_TIMEOUT,
    );
    this.rpc.notify("initialized");
    const limits = this.opts.readOnly ? READ_ONLY : { approvalPolicy: APPROVAL_POLICY, sandbox: SANDBOX };
    const settings = { cwd: this.opts.cwd, approvalsReviewer: REVIEWER, ...limits };
    const threadId = this.opts.resumeSessionId;
    if (threadId) {
      try {
        // Without the earlier turns, which can be large and are in the thread's own log anyway.
        this.opened(await this.resume({ threadId, excludeTurns: true, ...settings }));
        this.resumed = true;
        return;
      } catch (err) {
        if (this.rpc.closed || err instanceof InUse) throw err;
        this.opts.log?.(`codex: could not resume ${threadId}, starting fresh: ${String(err)}`);
      }
    }
    const instructions = (await this.opts.instructions?.()) ?? null;
    // Codex takes these only when a session starts, and in place of the user's own.
    const parts = [this.opts.readOnly ? READ_NOTE : this.opts.shared ? FOLDER_NOTE : GIT_NOTE, instructions].filter((p) => p !== null);
    const developerInstructions = [await this.ownInstructions(), ...parts].filter(Boolean).join("\n\n");
    const { model } = await this.model();
    this.opened(
      await this.rpc.request<OpenedThread>(
        "thread/start",
        { ...settings, ...(model ? { model } : {}), ...(developerInstructions ? { developerInstructions } : {}) },
        START_TIMEOUT,
      ),
    );
    this.told = instructions;
  }

  /** What to tell Codex about the model: nothing, as long as nobody has chosen one. */
  private async model(): Promise<{ model?: string; effort?: string }> {
    const choice: ModelChoice = this.opts.model?.() ?? NO_CHOICE;
    this.chosen = choice.model;
    if (!choice.model && !choice.effort && !this.named && !this.resumed) return {};
    const catalog = await readModels(this.rpc, this.opts.cwd);
    const { model, effort } = catalog ? resolveModel(catalog, choice) : choice;
    this.named = true;
    return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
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

  /**
   * Codex lets one process at a time have a conversation. Another VS Code window that ran the
   * last turn lets go of it when it sees this one's message, a moment after the first try here.
   * Starting over instead would lose what was said.
   */
  private async resume(params: object): Promise<OpenedThread> {
    const until = Date.now() + RELEASE_TIMEOUT;
    for (;;) {
      try {
        return await this.rpc.request<OpenedThread>("thread/resume", params, START_TIMEOUT);
      } catch (err) {
        if (!(err instanceof RpcError) || !/active writer/i.test(err.message)) throw err;
        if (Date.now() > until) throw new InUse();
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  }

  /**
   * Commands may run without a question only while the sandbox holds them and the user is the one
   * asked about leaving it. Codex says what it will really do (its own settings or the platform
   * can differ from what was asked for); anything else asks before every command. A session that
   * may only read never asks, so without its sandbox nothing would hold it and it does not start.
   */
  private opened(r: OpenedThread): void {
    if (this.opts.readOnly) {
      if (r.sandbox?.type !== "readOnly") throw new Error("Codex did not confirm that it can only read here, so it was not started.");
      this.sessionId = r.thread.id;
      this.policy = READ_ONLY.approvalPolicy;
      return;
    }
    this.sessionId = r.thread.id;
    const contained = r.sandbox?.type === "workspaceWrite" && (r.approvalsReviewer ?? REVIEWER) === REVIEWER;
    this.policy = contained ? APPROVAL_POLICY : CAUTIOUS_POLICY;
    if (!contained) this.opts.log?.(`codex: no sandbox for this session (${JSON.stringify(r.sandbox ?? null)}); every command asks first`);
  }

  async send(text: string): Promise<void> {
    if (this.turnId) throw new Error("Codex is still working on the last message.");
    this.stderr.length = 0;
    // New instructions are ignored on resume, so what changed since is told along with the message.
    const instructions = (await this.opts.instructions?.()) ?? this.told;
    const parts = instructions && instructions !== this.told ? [instructions, text] : [text];
    const r = await this.rpc.request<{ turn: { id: string } }>(
      "turn/start",
      {
        threadId: this.sessionId,
        input: parts.map((part) => ({ type: "text", text: part, text_elements: [] })),
        cwd: this.opts.cwd,
        approvalPolicy: this.policy,
        approvalsReviewer: REVIEWER,
        ...(await this.model()),
      },
      START_TIMEOUT,
    );
    this.told = instructions;
    // A turn that fails at once can report turn/completed before this reply arrives.
    if (!this.finishedTurns.has(r.turn.id)) this.turnStarted(r.turn.id);
  }

  respond(requestId: string, decision: ApprovalDecision): boolean {
    const question = this.approvals.get(requestId);
    if (!question || this.rpc.closed) return false;
    this.approvals.delete(requestId);
    this.rpc.respond(question.id, question.reply(decision));
    if (question.item && decision !== "deny") this.opts.listener.activity(itemActivity(question.item));
    return true;
  }

  async interrupt(): Promise<void> {
    const turnId = this.turnId;
    if (!turnId) return;
    this.interrupting = true;
    try {
      await this.rpc.request("turn/interrupt", { threadId: this.sessionId, turnId }, START_TIMEOUT);
    } catch (err) {
      // The turn ended on its own while the request was on its way.
      if (this.turnId === turnId) throw err;
    }
  }

  /** Ends the process. Resolves once it is gone, also for a second caller: on Windows its folder is in use until then. */
  dispose(): Promise<void> {
    return (this.disposing ??= this.end());
  }

  private async end(): Promise<void> {
    this.rpc.close(new Error("The session was closed."));
    if (this.exited) return;
    const exited = new Promise<void>((resolve) => this.child.once("exit", () => resolve()));
    // app-server exits when its input closes; force it only if it does not.
    this.child.stdin?.end();
    const timers = [setTimeout(() => killTree(this.child), 3000), setTimeout(() => this.child.kill("SIGKILL"), 5000)];
    await exited;
    timers.forEach(clearTimeout);
  }

  private emit(event: AgentEvent): void {
    if (!this.disposing) this.opts.listener.event(event);
  }

  /** Codex starts turns of its own too (working toward a goal), so nothing here assumes `send`. */
  private turnStarted(turnId: string): void {
    this.turnId = turnId;
    if (this.startedTurns.has(turnId)) return;
    this.startedTurns.add(turnId);
    this.usageAtTurnStart = this.usage?.total ?? null;
    this.baselinePending = this.usage === null;
    this.turnError = null;
    this.turnErrorCode = null;
    this.limits = null;
    this.interrupting = false;
    this.emit({ type: "turn-started", payload: { turnId } });
  }

  private onNotification(method: string, p: Record<string, unknown>): void {
    // Before the filter below: helper agents have their own thread, and ask about their edits too.
    const item = p?.item as CodexItem | undefined;
    if (item && method === "item/started") this.open.set(item.id, item);
    if (item && method === "item/completed") this.open.delete(item.id);
    if (typeof p?.threadId === "string" && this.sessionId && p.threadId !== this.sessionId) return;
    const listener = this.opts.listener;
    switch (method) {
      case "turn/started": {
        const turn = p.turn as { id?: string } | undefined;
        if (turn?.id) this.turnStarted(turn.id);
        return;
      }
      case "item/started": {
        if (!item) return;
        const activity = itemActivity(item);
        if (activity && !this.disposing) listener.activity(activity);
        return;
      }
      case "item/agentMessage/delta":
        if (typeof p.itemId === "string" && typeof p.delta === "string" && !this.disposing) listener.delta(p.itemId, p.delta);
        return;
      case "item/completed": {
        if (!item) return;
        // What is left of the conversation after this may not have the changed instructions.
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
        const turn = (p.turn ?? {}) as { id?: string; status?: string; error?: { message?: string; codexErrorInfo?: unknown } | null };
        if (this.usage) {
          this.emit({ type: "usage", payload: { turnId: turn.id ?? "", usage: usage(this.usage, this.usageAtTurnStart) } });
        }
        const status = turn.status === "failed" ? "failed" : turn.status === "interrupted" ? "interrupted" : "completed";
        const running = status === "interrupted" ? [...this.open.values()].filter((i) => i.type === "commandExecution") : [];
        for (const command of running) {
          const event = itemEvent(command, this.opts.cwd);
          if (event) this.emit(event);
        }
        const error = turn.error?.message ?? this.turnError;
        const limit = status === "failed" ? planLimit(turn.error?.codexErrorInfo ?? this.turnErrorCode, error, this.limits, this.chosen) : null;
        this.emit({ type: "turn-complete", payload: { turnId: turn.id ?? this.turnId, status, error, ...(limit && { limit }) } });
        if (turn.id) this.finishedTurns.add(turn.id);
        this.turnId = null;
        this.baselinePending = false;
        // Still open only when a helper agent asked: nobody will answer once the turn is over.
        for (const q of this.approvals.values()) this.rpc.respond(q.id, q.reply("deny"));
        this.approvals.clear();
        if (this.disposing) return;
        listener.activity(null);
        if (running.length) {
          // Codex leaves a stopped turn's commands running. Stop means stop: end the process with
          // them in it. The next message starts another that carries the conversation on.
          void this.dispose();
          listener.closed();
        }
        return;
      }
      case "account/rateLimits/updated": {
        const limits = p.rateLimits as CodexRateLimits | undefined;
        if (!limits) return;
        this.limits = limits;
        this.opts.limits?.(limits);
        return;
      }
      case "serverRequest/resolved": {
        // Codex dropped a question before it was answered. When the user stopped the turn, its end says so.
        const open = [...this.approvals].find(([, q]) => q.id === p.requestId);
        if (!open) return;
        this.approvals.delete(open[0]);
        if (!this.interrupting) this.emit({ type: "approval-decision", payload: { requestId: open[0], decision: "deny" } });
        return;
      }
      case "error": {
        const e = p as { error?: { message?: string; codexErrorInfo?: unknown }; willRetry?: boolean };
        const message = e.error?.message;
        if (!message) return;
        // Codex tries again by itself ("Reconnecting... 2/5"): say so, or the thread looks stuck.
        if (e.willRetry) {
          if (!this.disposing) listener.activity(message);
        } else if (this.turnId) {
          this.turnError = message;
          this.turnErrorCode = e.error?.codexErrorInfo;
        } else this.emit({ type: "error", payload: { message, detail: null } });
        return;
      }
      case "warning":
      case "guardianWarning":
      case "configWarning":
      case "deprecationNotice":
        this.opts.log?.(`codex: ${String(p.message ?? p.summary)}`);
        return;
      case "mcpServer/startupStatus/updated":
        if (p.status === "failed") this.opts.log?.(`codex: MCP server ${String(p.name)} did not start: ${String(p.error)}`);
        return;
      default:
        return;
    }
  }

  /** Every request gets an answer: a turn waits forever on one that does not. */
  private onRequest(id: RpcId, method: string, p: Record<string, unknown>): void {
    const text = (v: unknown) => (typeof v === "string" && v ? v : null);
    const item = this.open.get(String(p.itemId));
    switch (method) {
      case "item/commandExecution/requestApproval": {
        const host = text((p.networkApprovalContext as { host?: unknown } | null | undefined)?.host);
        const command = text(p.command);
        const what = host && !command ? { kind: "other" as const, title: `Connect to ${host}` } : { kind: "command" as const, title: command ? script(command) : "a command" };
        return this.ask({ id, item, reply: decided }, { ...what, cwd: text(p.cwd), reason: text(p.reason) });
      }
      case "item/fileChange/requestApproval": {
        // A move writes to its destination too, so both ends count.
        const changes = item?.changes ?? [];
        const paths = changes.flatMap((c) => (c.kind.move_path ? [c.path, c.kind.move_path] : [c.path]));
        const root = text(p.grantRoot);
        // With every command asking first Codex asks about every edit too; the worktree's own files need no question.
        if (this.policy === CAUTIOUS_POLICY && !root && paths.length && paths.every((f) => ordinaryEdit(this.opts.cwd, f))) {
          return this.rpc.respond(id, decided("allow"));
        }
        const title = root ? `Write files under ${root}` : this.editTitle(paths);
        return this.ask({ id, item, reply: decided }, { kind: "file-change", title, cwd: null, reason: text(p.reason) });
      }
      case "mcpServer/elicitation/request": {
        const meta = p._meta as { codex_approval_kind?: unknown; tool_name?: unknown; tool_params?: unknown; tool_description?: unknown } | null | undefined;
        if (meta?.codex_approval_kind !== "mcp_tool_call") break;
        const params = JSON.stringify(meta.tool_params ?? {});
        const title = `Use ${String(p.serverName)} · ${String(meta.tool_name)}${params === "{}" ? "" : ` with ${params.slice(0, 500)}`}`;
        return this.ask({ id, reply: toolDecided }, { kind: "other", title, cwd: null, reason: text(meta.tool_description) });
      }
    }
    // Questions this client cannot show (forms, extra permissions) are turned down, which Codex tells the model.
    this.opts.log?.(`codex: turned down ${method}`);
    this.rpc.respondError(id, -32601, `${CLIENT_NAME} does not support ${method}`);
  }

  private ask(question: Question, payload: Omit<Extract<AgentEvent, { type: "approval-request" }>["payload"], "requestId">): void {
    // A helper agent can outlive the turn; the thread is idle then, so there is nobody to ask.
    // One that may only read has nothing to ask for.
    if (!this.turnId || this.opts.readOnly) return this.rpc.respond(question.id, question.reply("deny"));
    const requestId = `${this.turnId}:${this.nextApproval++}`;
    this.approvals.set(requestId, question);
    // Codex reported the step as started, but it waits for the answer.
    if (!this.disposing) this.opts.listener.activity(null);
    this.emit({ type: "approval-request", payload: { requestId, ...payload } });
  }

  /** Names the files that made Codex ask, and why they did. */
  private editTitle(paths: readonly string[]): string {
    const { cwd } = this.opts;
    const special = paths.filter((f) => !ordinaryEdit(cwd, f));
    const files = (special.length ? special : paths).map((f) => relative(cwd, f)).join(", ") || "files";
    if (paths.length && !special.length) return `Edit ${files}`;
    return special.some((f) => insideOnDisk(cwd, f)) ? `Edit ${files}, which Codex protects` : `Edit ${files} outside its folder`;
  }

  private keepStderr(raw: string): void {
    // Codex colours its log lines and starts them with the time and level.
    // oxlint-disable-next-line no-control-regex
    const line = raw.replace(/\u001b\[[\d;]*m/g, "").replace(/^\S+Z\s+[A-Z]+\s+[\w:]+:\s*/, "");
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
          ? `Codex stopped (${how}) during the turn. The changes it made are still there.`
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
