import type { AgentEvent, AgentId, ApprovalDecision, Thread, ThreadEvent } from "../schema";
import type { AgentAdapter, AgentSession } from "./agent";
import { type NewEvent, ThreadError, type ThreadService } from "./threadService";

export interface RunnerHooks {
  /** New events were stored for a thread. */
  changed(threadId: string, events: ThreadEvent[]): void;
  delta(threadId: string, itemId: string, text: string): void;
  activity(threadId: string, text: string | null): void;
  /** Something went wrong outside a turn (storing an event failed). */
  failed(threadId: string, err: unknown): void;
}

interface Live {
  session: AgentSession | null;
  starting: Promise<AgentSession> | null;
}

/**
 * Connects threads to agent sessions: one session per thread, started on the first message
 * and kept for the turns after it. Everything a session reports is stored through the thread
 * service, in order, so the log stays the source of truth.
 */
export class AgentRunner {
  private readonly live = new Map<string, Live>();
  private readonly sending = new Set<string>();

  constructor(
    private readonly threads: ThreadService,
    private readonly adapterFor: (agent: AgentId) => AgentAdapter | null,
    private readonly hooks: RunnerHooks,
  ) {}

  /** Sends the user's message and starts a turn. Resolves once the agent has accepted it. */
  async send(threadId: string, text: string): Promise<void> {
    if (this.sending.has(threadId)) throw new ThreadError("The agent is still working on the last message.");
    this.sending.add(threadId);
    try {
      await this.sendNow(threadId, text);
    } finally {
      this.sending.delete(threadId);
    }
  }

  private async sendNow(threadId: string, text: string): Promise<void> {
    const t = this.threads.get(threadId);
    if (t.status === "archived") throw new ThreadError("Restore the thread before sending it a message.");
    if (t.status === "paused") throw new ThreadError("Resume the thread before sending it a message.");
    if (t.status !== "idle") throw new ThreadError("The agent is still working on the last message.");
    const ensured = await this.threads.ensureWorktree(threadId);
    if (ensured.events.length) this.hooks.changed(threadId, ensured.events);
    await this.store(threadId, [{ type: "user-message", payload: { text } }]);

    let session: AgentSession;
    try {
      session = await this.session(ensured.thread);
    } catch (err) {
      await this.store(threadId, [{ type: "error", payload: { message: messageOf(err), detail: null } }]);
      return;
    }
    try {
      await session.send(text);
    } catch (err) {
      await this.store(threadId, [
        { type: "turn-complete", payload: { turnId: null, status: "failed", error: messageOf(err) } },
      ]);
    }
  }

  /** Passes the user's answer to the waiting agent and records it. */
  async respond(threadId: string, requestId: string, decision: ApprovalDecision): Promise<void> {
    const session = this.live.get(threadId)?.session;
    if (!session || !session.respond(requestId, decision)) {
      throw new ThreadError("The agent is no longer waiting for that answer.");
    }
    await this.store(threadId, [{ type: "approval-decision", payload: { requestId, decision } }]);
  }

  async interrupt(threadId: string): Promise<void> {
    const session = this.live.get(threadId)?.session;
    if (!session) {
      // Nothing is running, but the thread thinks so (the agent process died quietly): settle it.
      const t = this.threads.get(threadId);
      if (t.status === "running" || t.status === "awaiting-approval") {
        await this.store(threadId, [
          { type: "turn-complete", payload: { turnId: null, status: "interrupted", error: null } },
        ]);
      }
      return;
    }
    await session.interrupt();
  }

  /** Starts a fresh agent process for the thread, carrying on the agent's own session. */
  async restart(threadId: string): Promise<void> {
    await this.stop(threadId);
    const t = this.threads.get(threadId);
    if (t.status === "running" || t.status === "awaiting-approval") {
      await this.store(threadId, [
        { type: "turn-complete", payload: { turnId: null, status: "interrupted", error: null } },
      ]);
    }
    const ensured = await this.threads.ensureWorktree(threadId);
    if (ensured.events.length) this.hooks.changed(threadId, ensured.events);
    try {
      await this.session(ensured.thread);
    } catch (err) {
      await this.store(threadId, [{ type: "error", payload: { message: messageOf(err), detail: null } }]);
    }
  }

  /** Ends the thread's agent process (archive, discard, or the extension shutting down). */
  async stop(threadId: string): Promise<void> {
    const live = this.live.get(threadId);
    this.live.delete(threadId);
    if (!live) return;
    const session = live.session ?? (await live.starting?.catch(() => null));
    await session?.dispose().catch(() => undefined);
    this.hooks.activity(threadId, null);
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.live.keys()].map((id) => this.stop(id)));
  }

  private session(thread: Thread): Promise<AgentSession> {
    const live = this.live.get(thread.id);
    if (live?.session) return Promise.resolve(live.session);
    if (live?.starting) return live.starting;
    const adapter = this.adapterFor(thread.agent);
    if (!adapter) return Promise.reject(new ThreadError(`${thread.agent} cannot run threads yet.`));
    if (!thread.worktreePath) return Promise.reject(new ThreadError("This thread has no worktree."));

    const id = thread.id;
    const entry: Live = { session: null, starting: null };
    const current = () => this.live.get(id) === entry;
    entry.starting = adapter
      .start({
        cwd: thread.worktreePath,
        resumeSessionId: thread.agentSessionId,
        instructions: null,
        listener: {
          event: (e: AgentEvent) => {
            if (current()) void this.store(id, [e as NewEvent]);
          },
          delta: (itemId, text) => {
            if (current()) this.hooks.delta(id, itemId, text);
          },
          activity: (text) => {
            if (current()) this.hooks.activity(id, text);
          },
          closed: () => {
            if (!current()) return;
            this.live.delete(id);
            this.hooks.activity(id, null);
          },
        },
      })
      .then(async (session) => {
        entry.session = session;
        entry.starting = null;
        if (!current()) {
          await session.dispose();
          throw new ThreadError("The thread was stopped while its agent was starting.");
        }
        if (session.sessionId !== thread.agentSessionId) {
          await this.store(id, [{ type: "session-started", payload: { sessionId: session.sessionId, resumed: session.resumed } }]);
        }
        return session;
      })
      .catch((err: unknown) => {
        if (current()) this.live.delete(id);
        throw err;
      });
    this.live.set(id, entry);
    return entry.starting;
  }

  /** Stores events in order; reports a failure to store instead of throwing from a callback. */
  private async store(threadId: string, events: NewEvent[]): Promise<void> {
    try {
      const done = await this.threads.record(threadId, events);
      this.hooks.changed(threadId, done.events);
    } catch (err) {
      this.hooks.failed(threadId, err);
    }
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
