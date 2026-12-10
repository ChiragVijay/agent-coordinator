/**
 * Data model shared by the extension host and the webview. Browser-safe: no Node imports.
 * Every persisted shape has a Zod schema, so files written by hand (or by an older build)
 * are validated on the way in instead of trusted.
 */
import { z } from "zod";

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

export const ThreadStatus = z.enum(["idle", "running", "awaiting-approval", "paused", "archived"]);
export type ThreadStatus = z.infer<typeof ThreadStatus>;

export const Thread = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  agent: AgentId,
  status: ThreadStatus,
  /** Absolute path of the thread's git worktree; null once it has been removed. */
  worktreePath: z.string().nullable(),
  /** Branch the worktree is on; null once a discard deleted it. */
  branch: z.string().nullable(),
  baseBranch: z.string(),
  agentSessionId: z.string().nullable(),
  /** Why the worktree was kept when the thread was archived (e.g. uncommitted changes). */
  keptReason: z.string().nullable(),
  discarded: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Thread = z.infer<typeof Thread>;

const base = { v: z.literal(1), ts: z.string(), threadId: z.string() };

/**
 * One line of a thread's append-only log. Lifecycle events carry everything needed to
 * rebuild the thread snapshot by replay; agent events (M2+) carry a free-form payload
 * that the adapters normalize.
 */
export const ThreadEvent = z.discriminatedUnion("type", [
  z.object({ ...base, type: z.literal("thread-created"), payload: Thread }),
  z.object({ ...base, type: z.literal("thread-renamed"), payload: z.object({ name: z.string().min(1) }) }),
  z.object({
    ...base,
    type: z.literal("status-changed"),
    payload: z.object({ status: ThreadStatus, reason: z.string().optional() }),
  }),
  z.object({
    ...base,
    type: z.literal("worktree-removed"),
    payload: z.object({ branchDeleted: z.boolean(), discarded: z.boolean() }),
  }),
  z.object({
    ...base,
    type: z.literal("worktree-kept"),
    payload: z.object({ reason: z.string() }),
  }),
  z.object({
    ...base,
    type: z.literal("worktree-restored"),
    payload: z.object({ worktreePath: z.string() }),
  }),
  ...(
    [
      "user-message",
      "agent-message",
      "tool-call",
      "approval-request",
      "approval-decision",
      "file-change",
      "turn-complete",
      "error",
    ] as const
  ).map((type) => z.object({ ...base, type: z.literal(type), payload: z.record(z.string(), z.unknown()) })),
]);
export type ThreadEvent = z.infer<typeof ThreadEvent>;
export type ThreadEventType = ThreadEvent["type"];

export const Editor = z.enum(["user", "coordinator"]);
export type Editor = z.infer<typeof Editor>;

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

export const Handoff = z.object({
  id: z.string(),
  from: z.string(),
  to: z.string(),
  body: z.string(),
  createdAt: z.string(),
  consumedAt: z.string().nullable(),
});
export type Handoff = z.infer<typeof Handoff>;
