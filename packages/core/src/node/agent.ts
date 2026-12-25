import type { ModelChoice } from "../models";
import type { AgentStatus } from "../protocol";
import type { AgentEvent, AgentId, ApprovalDecision } from "../schema";

/** What a running session tells the thread it belongs to. */
export interface SessionListener {
  /** Something worth keeping happened; it goes into the thread's log. */
  event(event: AgentEvent): void;
  /** Agent text as it streams. Not stored: the finished message arrives as an event. */
  delta(itemId: string, text: string): void;
  /** What the agent is doing right now, or null when it is between steps. */
  activity(text: string | null): void;
  /** The session ended on its own (the agent process exited). */
  closed(): void;
}

/**
 * What an agent should know before the user's own words: the project memory, or its role. Asked
 * for again before every turn, because it changes: an agent that was last told something else
 * (or was resumed, and may have been) is told the new text along with that turn.
 */
export type Instructions = () => Promise<string | null>;

export interface StartOptions {
  /** The thread's worktree, or the user's folder; the agent works only here. */
  cwd: string;
  /** The agent's own session id from an earlier run, to carry on where it left off. */
  resumeSessionId: string | null;
  instructions: Instructions | null;
  /** The model to use, asked for again before every turn. Left out, the agent uses its own default. */
  model?: () => ModelChoice;
  /** The agent may look but not touch: no edits, no commands that write, and no asking to. */
  readOnly?: boolean;
  /** `cwd` is the user's own folder, not a copy made for this thread. */
  shared?: boolean;
  listener: SessionListener;
}

/** One agent conversation, kept alive across the turns of one thread. */
export interface AgentSession {
  readonly sessionId: string;
  /** False when a resume was asked for but the agent started fresh. */
  readonly resumed: boolean;
  /** Starts a turn. Resolves once the agent has accepted it, not when it ends. */
  send(text: string): Promise<void>;
  /** Answers an approval request the session raised. Returns false when it is no longer waiting. */
  respond(requestId: string, decision: ApprovalDecision): boolean;
  /** Asks the agent to stop the current turn. */
  interrupt(): Promise<void>;
  dispose(): Promise<void>;
}

/** Runs one kind of agent. Adapters live in packages/adapters/*. */
export interface AgentAdapter {
  readonly id: AgentId;
  /** Finds the agent, reads its version and checks that it is signed in. */
  detect(): Promise<AgentStatus>;
  start(options: StartOptions): Promise<AgentSession>;
}

/** The same agent, with every session it starts given these instructions. */
export function withInstructions(adapter: AgentAdapter, instructions: Instructions): AgentAdapter {
  return {
    id: adapter.id,
    detect: () => adapter.detect(),
    start: (options) => adapter.start({ ...options, instructions }),
  };
}
