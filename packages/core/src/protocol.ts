/**
 * The postMessage protocol between the extension host and the webview. Both sides parse
 * every incoming message with these schemas, so drift between the two builds fails loudly.
 */
import { z } from "zod";
import { AgentId, MemoryView, StorageMode, Thread, ThreadEvent } from "./schema";

export const RepoState = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), root: z.string(), branch: z.string() }),
  z.object({ ok: z.literal(false), reason: z.string() }),
]);
export type RepoState = z.infer<typeof RepoState>;

/** Where new worktrees go: the full path, and a short form for showing it (`../repo.worktrees`). */
export const WorktreeFolder = z.object({ path: z.string(), label: z.string() });
export type WorktreeFolder = z.infer<typeof WorktreeFolder>;

export const AppState = z.object({
  project: z
    .object({
      name: z.string(),
      storageMode: StorageMode,
      root: z.string(),
      /** Null when the folder is not a git repository. */
      worktrees: WorktreeFolder.nullable(),
    })
    .nullable(),
  repo: RepoState,
  threads: z.array(Thread),
  summaries: z.record(z.string(), z.string()),
  memory: MemoryView,
});
export type AppState = z.infer<typeof AppState>;

export const HostMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("state"), state: AppState }),
  z.object({ type: z.literal("events"), threadId: z.string(), events: z.array(ThreadEvent), skipped: z.number() }),
  z.object({ type: z.literal("busy"), busy: z.boolean(), label: z.string().optional() }),
  z.object({ type: z.literal("error"), message: z.string() }),
  z.object({ type: z.literal("navigate"), view: z.enum(["chat", "threads", "memory", "new-thread"]) }),
  z.object({ type: z.literal("openThread"), id: z.string() }),
]);
export type HostMessage = z.infer<typeof HostMessage>;

const id = z.string().min(1);
const name = z.string().trim().min(1).max(80);

export const WebviewMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready") }),
  z.object({ type: z.literal("refresh") }),
  z.object({ type: z.literal("createThread"), name, agent: AgentId }),
  z.object({ type: z.literal("renameThread"), id, name }),
  z.object({ type: z.literal("pauseThread"), id }),
  z.object({ type: z.literal("resumeThread"), id }),
  z.object({ type: z.literal("archiveThread"), id }),
  z.object({ type: z.literal("restoreThread"), id }),
  z.object({ type: z.literal("discardThread"), id }),
  z.object({ type: z.literal("openWorktree"), id, newWindow: z.boolean() }),
  z.object({ type: z.literal("loadEvents"), id }),
  z.object({ type: z.literal("saveSection"), heading: z.string().trim().min(1), body: z.string() }),
  z.object({ type: z.literal("addSection"), heading: z.string().trim().min(1).max(80) }),
  z.object({ type: z.literal("acceptProposal"), id }),
  z.object({ type: z.literal("dismissProposal"), id }),
  z.object({ type: z.literal("openMemoryFile") }),
  z.object({ type: z.literal("switchStorage") }),
  z.object({ type: z.literal("openWorktreeSettings") }),
]);
export type WebviewMessage = z.infer<typeof WebviewMessage>;
