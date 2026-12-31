/**
 * Data model shared by the extension host and the webview. Browser-safe: no Node imports.
 * Every persisted shape has a Zod schema, so files written by hand (or by an older build)
 * are validated on the way in instead of trusted.
 */
import { z } from "zod";
import { ModelChoice } from "./models";

export const SCHEMA_VERSION = 1;

export const StorageMode = z.enum(["extension", "repo"]);
export type StorageMode = z.infer<typeof StorageMode>;

export const Project = z.object({
  schemaVersion: z.number().int().positive(),
  id: z.string().min(1),
  name: z.string().min(1),
  storageMode: StorageMode,
  createdAt: z.string(),
});
export type Project = z.infer<typeof Project>;

/** `codex`, or `acp:<command>` for any Agent Client Protocol agent (Copilot CLI first). */
export const AgentId = z.union([
  z.literal("codex"),
  z.templateLiteral(["acp:", z.string().min(1)]),
]);
export type AgentId = z.infer<typeof AgentId>;

/** `paused` was a status in earlier builds; a thread that still has it reads as idle. */
export const ThreadStatus = z.preprocess(
  (s) => (s === "paused" ? "idle" : s),
  z.enum(["idle", "running", "awaiting-approval", "archived"]),
);
export type ThreadStatus = z.infer<typeof ThreadStatus>;

/** Token counts for one turn or a whole thread, as the agent reports them. */
export const Tokens = z.object({
  input: z.number().nonnegative(),
  cachedInput: z.number().nonnegative(),
  output: z.number().nonnegative(),
  reasoningOutput: z.number().nonnegative(),
  total: z.number().nonnegative(),
});
export type Tokens = z.infer<typeof Tokens>;

/** What a thread has used so far: the last turn, the whole thread, and how full the context is. */
export const ThreadUsage = z.object({
  lastTurn: Tokens,
  total: Tokens,
  /** Tokens in the model's context after the last turn. */
  contextTokens: z.number().nonnegative(),
  /** The model's context window, when the agent reports it. */
  contextWindow: z.number().positive().nullable(),
});
export type ThreadUsage = z.infer<typeof ThreadUsage>;

export const MergeStrategy = z.enum(["squash", "merge"]);
export type MergeStrategy = z.infer<typeof MergeStrategy>;

/**
 * Where a task works. `auto` and `worktree` are a copy of the repo of its own, whose changes the
 * user reviews and merges; an `auto` copy goes away again when nothing was changed in it.
 * `folder` edits the user's own files, and `read-only` looks at them but cannot write.
 */
export const Place = z.enum(["auto", "worktree", "folder", "read-only"]);
export type Place = z.infer<typeof Place>;

/** The task works in a copy of the repo, with a branch to review and merge. */
export const hasCopy = (t: { place: Place }): boolean => t.place === "auto" || t.place === "worktree";

export const Editor = z.enum(["user", "coordinator"]);
export type Editor = z.infer<typeof Editor>;

/** A message that waits: for a free slot, for the agent to finish what it is doing, or for `after`. */
export const Queued = z.object({
  /** Empty in the log when the user took the message back (see `TAKEN_BACK`). */
  text: z.string(),
  by: Editor,
  /** The task whose work this builds on: it starts once that one is merged, or done when it has nothing to merge. */
  after: z.string().nullable(),
});
export type Queued = z.infer<typeof Queued>;

/**
 * Puts a message in the queue. With `added` it goes after whatever waits at that place in the log, as
 * another window can have added to that, sent it or taken it back just before. `text` is all of it as
 * this window knew it, for 0.2.0, which does not read `added`.
 */
export const QueuedNow = Queued.extend({ added: z.string().optional() });

/**
 * What the log gets when the user takes back the message that waits. Not an event of its own: 0.2.0
 * would skip that one as damaged, and still send the message. It reads this as an empty message that
 * waits for its own task, so there it never starts by itself either.
 */
export const TAKEN_BACK = (id: string, by: Editor): Queued => ({ text: "", by, after: id });

/** What a task's copy of the repo gets before an agent works in it, as the user set it. */
export const Setup = z.object({
  /** Run in the copy, by the system's own shell. Empty runs nothing. */
  command: z.string().trim().max(2000).regex(/^[^\r\n\0]*$/, "The setup command has to be one line."),
  /** Files that git ignores, such as `.env`, by their path from the main folder. */
  files: z.array(z.string().trim().min(1).max(500)).max(50),
});
export type Setup = z.infer<typeof Setup>;

export const NO_SETUP: Setup = { command: "", files: [] };
export const hasSetup = (s: Setup): boolean => s.command !== "" || s.files.length > 0;

/**
 * A copy that is not set up yet: it happens before the next message (`due`), or the user has to
 * say how to go on, because it `failed` or could run code that the task wrote (`asks`).
 */
export const SetupState = z.enum(["due", "asks", "failed"]);
export type SetupState = z.infer<typeof SetupState>;

/** The agent could not go on because its plan, or the credit behind its API key, has run out. */
export const PlanLimit = z.object({
  /** When there is more. Null when that was not said, as for a key: then it takes the user to change something. */
  resetsAt: z.string().nullable(),
  /** Set when only this model has run out, so others can still go on. Null is the agent's default. */
  model: z.string().nullable().optional(),
});
export type PlanLimit = z.infer<typeof PlanLimit>;

/** What the user sees as a task: one piece of work for an agent, with its own conversation. */
export const Thread = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  agent: AgentId,
  status: ThreadStatus,
  /** Threads made before there was a choice all have a copy. */
  place: Place.default("worktree"),
  /** Its next message, for as long as that waits. A new thread that waits has no worktree yet. */
  queued: Queued.nullable().default(null),
  /** The user took back the last message that waited, and nothing was sent since. */
  takenBack: z.boolean().optional(),
  /** Who sent the last message. The coordinator hears how the ones it sent ended. */
  askedBy: Editor.default("user"),
  /** The start of the last thing its agent said. */
  said: z.string().nullable().default(null),
  /** Absolute path of the thread's git worktree; null once it has been removed. */
  worktreePath: z.string().nullable(),
  /** Branch the worktree is on; null once a discard deleted it. */
  branch: z.string().nullable(),
  baseBranch: z.string(),
  /** Null once the copy is ready to work in, or when there is nothing to set up. */
  setup: SetupState.nullable().default(null),
  agentSessionId: z.string().nullable(),
  /** Why the worktree was kept when the thread was archived (e.g. uncommitted changes). */
  keptReason: z.string().nullable(),
  discarded: z.boolean(),
  /** The model picked for this thread; null follows the settings. */
  model: ModelChoice.nullable().default(null),
  /** Tokens used, once the agent has reported any. */
  usage: ThreadUsage.nullable().default(null),
  /** One line on where the thread stands, for the thread list ("Wants to run pnpm test"). */
  note: z.string().nullable().default(null),
  /** Approval requests in the current turn that have no answer yet. */
  pendingApprovals: z.array(z.string()).default([]),
  /**
   * Its last turn was stopped by the plan's limit, or by that of its `model`, or going on after one
   * ended in another `error`. `until` is when it can go on; null when that is not known. `model` is
   * the one that ran out.
   */
  limited: z.object({ at: z.string(), until: z.string().nullable(), why: z.enum(["plan", "model", "error"]).default("plan"), model: z.string().nullable().optional() }).nullable().default(null),
  /**
   * Going on after a limit. `auto`: what the user chose for this thread, null follows the settings.
   * `tries`: how often it went on by itself since it last got something done. `reset`: the last
   * reset that was named since then, for a refusal that names none.
   */
  resume: z.object({ auto: z.boolean().nullable(), tries: z.number().int().nonnegative(), reset: z.string().optional() }).default({ auto: null, tries: 0 }),
  /** When its last turn began, and the last one that got something done. */
  turnAt: z.string().optional(),
  workedAt: z.string().optional(),
  /** The user is done with it as it is, merged or not. Anything that happens in it afterwards takes that back. */
  markedDone: z.boolean().default(false),
  /** Set once the thread's branch has been merged. */
  merged: z
    .object({ commit: z.string(), into: z.string(), at: z.string(), tip: z.string() })
    .nullable()
    .default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Thread = z.infer<typeof Thread>;

const base = { v: z.literal(1), ts: z.string(), threadId: z.string() };

/** How a command or other tool call ended. */
export const StepStatus = z.enum(["completed", "failed", "declined", "interrupted"]);
export type StepStatus = z.infer<typeof StepStatus>;

export const FileStat = z.object({
  path: z.string(),
  kind: z.enum(["add", "delete", "update"]),
  added: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative(),
});
export type FileStat = z.infer<typeof FileStat>;

export const ApprovalDecision = z.enum(["allow", "allow-always", "deny"]);
export type ApprovalDecision = z.infer<typeof ApprovalDecision>;

/**
 * What an agent did, normalized so storage and the UI never know which agent ran. Adapters
 * emit these; the thread service stamps and stores them.
 */
export const AgentEventPayloads = {
  "session-started": z.object({ sessionId: z.string(), resumed: z.boolean() }),
  "turn-started": z.object({ turnId: z.string() }),
  "agent-message": z.object({ itemId: z.string(), text: z.string() }),
  "tool-call": z.object({
    itemId: z.string(),
    tool: z.enum(["command", "mcp", "web-search", "other"]),
    /** The command line, or the tool's name. */
    title: z.string(),
    status: StepStatus,
    exitCode: z.number().int().nullable(),
    /** The end of the tool's output, trimmed to a few kilobytes. */
    output: z.string(),
    durationMs: z.number().nonnegative().nullable(),
  }),
  "file-change": z.object({ itemId: z.string(), status: StepStatus, files: z.array(FileStat) }),
  "approval-request": z.object({
    requestId: z.string(),
    kind: z.enum(["command", "file-change", "other"]),
    /** What would happen: the command line, or a short description. */
    title: z.string(),
    cwd: z.string().nullable(),
    reason: z.string().nullable(),
  }),
  "approval-decision": z.object({ requestId: z.string(), decision: ApprovalDecision }),
  usage: z.object({ turnId: z.string(), usage: ThreadUsage }),
  "turn-complete": z.object({
    turnId: z.string().nullable(),
    status: z.enum(["completed", "interrupted", "failed"]),
    error: z.string().nullable(),
    /** Set when the turn failed because the plan ran out. */
    limit: PlanLimit.nullish(),
  }),
  /** The agent stopped or reported a problem; `detail` is its own words (a stderr line). */
  error: z.object({ message: z.string(), detail: z.string().nullable() }),
} as const;

export type AgentEventType = keyof typeof AgentEventPayloads;
export type AgentEvent = {
  [K in AgentEventType]: { type: K; payload: z.infer<(typeof AgentEventPayloads)[K]> };
}[AgentEventType];

const agentEvent = <K extends AgentEventType>(type: K) =>
  z.object({ ...base, type: z.literal(type), payload: AgentEventPayloads[type] });

/**
 * One line of a thread's append-only log. Every event carries what is needed to rebuild the
 * thread snapshot by replay.
 */
export const ThreadEvent = z.discriminatedUnion("type", [
  z.object({ ...base, type: z.literal("thread-created"), payload: Thread }),
  z.object({ ...base, type: z.literal("thread-renamed"), payload: z.object({ name: z.string().min(1) }) }),
  z.object({
    ...base,
    type: z.literal("model-changed"),
    payload: z.object({ model: ModelChoice.nullable() }),
  }),
  z.object({
    ...base,
    type: z.literal("status-changed"),
    payload: z.object({ status: ThreadStatus }),
  }),
  z.object({
    ...base,
    type: z.literal("worktree-removed"),
    payload: z.object({ branchDeleted: z.boolean(), discarded: z.boolean(), reason: z.string().optional() }),
  }),
  z.object({
    ...base,
    type: z.literal("worktree-kept"),
    payload: z.object({ reason: z.string() }),
  }),
  z.object({
    ...base,
    type: z.literal("worktree-restored"),
    payload: z.object({ worktreePath: z.string(), setup: SetupState.nullable().default(null) }),
  }),
  /** The copy a queued thread works in, made when it starts. */
  z.object({
    ...base,
    type: z.literal("worktree-created"),
    payload: z.object({ worktreePath: z.string(), branch: z.string(), baseBranch: z.string(), setup: SetupState.nullable().default(null) }),
  }),
  /** How setting up the copy went, or that the user has it run again (`due`). What the command printed is never kept, as it can hold secrets. */
  z.object({
    ...base,
    type: z.literal("setup"),
    payload: z.object({ result: z.enum([...SetupState.options, "done", "skipped"]), note: z.string().nullable() }),
  }),
  z.object({ ...base, type: z.literal("queued"), payload: QueuedNow }),
  z.object({ ...base, type: z.literal("marked-done"), payload: z.object({ done: z.boolean() }) }),
  z.object({ ...base, type: z.literal("user-message"), payload: z.object({ text: z.string(), by: Editor.default("user") }) }),
  /** A turn that the plan's limit had stopped goes on: at the reset, or because the user asked. */
  z.object({ ...base, type: z.literal("resumed"), payload: z.object({ by: z.enum(["app", "user"]) }) }),
  /** Whether the thread goes on by itself after a limit, when the user chose that for this one. */
  z.object({ ...base, type: z.literal("auto-resume"), payload: z.object({ on: z.boolean() }) }),
  z.object({
    ...base,
    type: z.literal("merged"),
    payload: z.object({
      /** The commit made on the base branch. */
      commit: z.string(),
      into: z.string(),
      strategy: MergeStrategy,
      files: z.number().int().nonnegative(),
      /** The thread branch's commit that was merged, so cleanup can tell it is safe to delete. */
      tip: z.string(),
    }),
  }),
  agentEvent("session-started"),
  agentEvent("turn-started"),
  agentEvent("agent-message"),
  agentEvent("tool-call"),
  agentEvent("file-change"),
  agentEvent("approval-request"),
  agentEvent("approval-decision"),
  agentEvent("usage"),
  agentEvent("turn-complete"),
  agentEvent("error"),
]);
export type ThreadEvent = z.infer<typeof ThreadEvent>;

export const SectionMeta = z.object({
  updatedBy: Editor,
  updatedAt: z.string(),
  /** Hash of the body as last written by us; a mismatch means someone edited memory.md by hand. */
  hash: z.string(),
});
export type SectionMeta = z.infer<typeof SectionMeta>;

export const MemoryMeta = z.object({
  v: z.literal(1),
  sections: z.record(z.string(), SectionMeta),
});
export type MemoryMeta = z.infer<typeof MemoryMeta>;

export const MemoryProposal = z.object({
  id: z.string(),
  heading: z.string(),
  before: z.string(),
  after: z.string(),
  by: Editor,
  reason: z.string().optional(),
  createdAt: z.string(),
});
export type MemoryProposal = z.infer<typeof MemoryProposal>;

export const MemoryProposals = z.object({ v: z.literal(1), proposals: z.array(MemoryProposal) });
export type MemoryProposals = z.infer<typeof MemoryProposals>;

export const MemorySectionView = z.object({
  heading: z.string(),
  body: z.string(),
  updatedBy: Editor,
  updatedAt: z.string().nullable(),
});
export type MemorySectionView = z.infer<typeof MemorySectionView>;

export const MemoryView = z.object({
  preamble: z.string(),
  sections: z.array(MemorySectionView),
  proposals: z.array(MemoryProposal),
});
export type MemoryView = z.infer<typeof MemoryView>;
