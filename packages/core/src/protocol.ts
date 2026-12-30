/**
 * The postMessage protocol between the extension host and the webview. Both sides parse
 * every incoming message with these schemas, so drift between the two builds fails loudly.
 */
import { ModelCatalog, ModelChoice, NO_CHOICE } from "./models";
import { z } from "zod";
import { ChatEvent, ChatState } from "./chat";
import { DiffStats, ThreadDiff } from "./diff";
import { MAX_COMMIT_MESSAGE } from "./ids";
import { DEFAULT_LIMIT, MAX_LIMIT } from "./queue";
import { UsageReport } from "./usage";
import { AgentId, ApprovalDecision, MemoryView, MergeStrategy, Place, Setup, StorageMode, Thread, ThreadEvent } from "./schema";

export const RepoState = z.discriminatedUnion("ok", [
  /** `empty`: it has no commit yet, and threads start from one. The `openSourceControl` message leads to it. */
  z.object({ ok: z.literal(true), root: z.string(), branch: z.string(), empty: z.boolean().default(false) }),
  /** `fix` is what the page offers to do about it: the `openFolder` or `initRepository` message. */
  z.object({ ok: z.literal(false), reason: z.string(), fix: z.enum(["open-folder", "init-repository"]).nullable().default(null) }),
]);
export type RepoState = z.infer<typeof RepoState>;

/** Where new worktrees go: the full path, and a short form for showing it (`../repo.worktrees`). */
export const WorktreeFolder = z.object({ path: z.string(), label: z.string() });
export type WorktreeFolder = z.infer<typeof WorktreeFolder>;

/** Whether an agent can run here, found by looking on PATH and asking the agent itself. */
export const AgentStatus = z.object({
  agent: AgentId,
  state: z.enum(["ready", "signed-out", "not-found", "outdated", "error"]),
  /** The executable that will run, and its version, when found. */
  path: z.string().nullable(),
  version: z.string().nullable(),
  /** How the agent is signed in ("ChatGPT", "API key"), when it says. */
  account: z.string().nullable(),
  /** A command the user can run to fix the state (install, update or sign in). */
  fix: z.string().nullable(),
  /** One plain line on the state, for when it is not ready. */
  message: z.string().nullable(),
  /** What there is to choose from; null when the agent did not say. */
  models: ModelCatalog.nullable().default(null),
});
export type AgentStatus = z.infer<typeof AgentStatus>;

/** The thread worktrees on disk. */
export const WorktreeUsage = z.object({
  count: z.number().int().nonnegative(),
  /** Total size, or null until the first background measurement finishes. */
  bytes: z.number().nonnegative().nullable(),
  perThread: z.record(z.string(), z.number().nonnegative()),
});
export type WorktreeUsage = z.infer<typeof WorktreeUsage>;

/** The sidebar's colours. "auto" takes them from VS Code's own theme. */
export const THEMES = ["auto", "light", "paper", "dark", "midnight", "nord", "dracula", "catppuccin", "solarized"] as const;
export const Theme = z.enum(THEMES);
export type Theme = z.infer<typeof Theme>;

/** What the Settings page can change, besides where the memory and the worktrees are kept. */
export const Settings = z.object({
  theme: Theme,
  coordinatorModel: ModelChoice,
  /** The coordinator's tasks start at once; otherwise each waits for the user's click. */
  startTasks: z.boolean(),
  /** For threads that have no choice of their own. */
  taskModel: ModelChoice,
  tasksAtOnce: z.number().int().min(1).max(MAX_LIMIT),
  /** The coordinator's changes to the memory are made at once; otherwise each waits for the user's OK. */
  autoMemory: z.boolean(),
  removeAfterMerge: z.boolean(),
  /** What the plan's limit stopped goes on by itself once the plan resets; otherwise it waits for the user's click. */
  autoResume: z.boolean(),
});
export type Settings = z.infer<typeof Settings>;

export const DEFAULT_SETTINGS: Settings = {
  theme: "auto",
  coordinatorModel: NO_CHOICE,
  startTasks: true,
  taskModel: NO_CHOICE,
  tasksAtOnce: DEFAULT_LIMIT,
  autoMemory: true,
  removeAfterMerge: true,
  autoResume: true,
};

/** A worktree that "Clean up" can remove, or one it keeps and why. */
export const CleanupCandidate = z.object({
  threadId: z.string(),
  name: z.string(),
  bytes: z.number().nonnegative().nullable(),
  reason: z.string(),
  /** Set when the worktree is kept no matter what, with the reason ("2 uncommitted files"). */
  keptBecause: z.string().nullable(),
});
export type CleanupCandidate = z.infer<typeof CleanupCandidate>;

export const MergeCheck = z.object({ label: z.string(), ok: z.boolean(), detail: z.string().nullable() });
export type MergeCheck = z.infer<typeof MergeCheck>;

/** Why nothing was merged: in a sentence, with what git or a commit hook printed about it, if anything. */
export const MergeFailure = z.object({
  ok: z.literal(false),
  message: z.string(),
  output: z.string().nullable(),
  conflicts: z.array(z.string()),
});
export type MergeFailure = z.infer<typeof MergeFailure>;

export const MergeResult = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    commit: z.string(),
    strategy: MergeStrategy,
    into: z.string(),
    worktreeRemoved: z.boolean(),
    branchDeleted: z.boolean(),
    archived: z.boolean(),
  }),
  MergeFailure,
]);
export type MergeResult = z.infer<typeof MergeResult>;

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
  memory: MemoryView,
  agents: z.array(AgentStatus),
  /** When agents were last looked for; null while the first scan runs. */
  agentsScannedAt: z.string().nullable(),
  /** Changes on each thread's branch against its base, for threads that have any. */
  stats: z.record(z.string(), DiffStats),
  worktreeUsage: WorktreeUsage.nullable(),
  settings: Settings,
  /** Threads whose turn another VS Code window on the same repository is running now. */
  elsewhere: z.array(z.string()).default([]),
  chat: ChatState.default({ running: false, elsewhere: false }),
  /** Threads being merged right now. A merge cannot be called back once it has started. */
  merging: z.array(z.string()).default([]),
  /** Threads whose last merge failed, until they are merged, sent a message or archived. */
  mergeFailed: z.record(z.string(), MergeFailure).default({}),
  /** What is left of the agent's plan. Null until a page has asked for it, or an agent has told. */
  usage: UsageReport.nullable().default(null),
  /** The plan has run out, so nothing in the queue starts before `until`, or before a turn goes through when that is null. */
  hold: z.object({ until: z.string().nullable() }).nullable().default(null),
});
export type AppState = z.infer<typeof AppState>;

export const HostMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("state"), state: AppState }),
  z.object({ type: z.literal("events"), threadId: z.string(), events: z.array(ThreadEvent), skipped: z.number() }),
  z.object({ type: z.literal("busy"), busy: z.boolean(), label: z.string().optional() }),
  z.object({ type: z.literal("error"), message: z.string() }),
  z.object({ type: z.literal("navigate"), view: z.enum(["chat", "threads", "memory", "new-thread", "settings"]) }),
  /** `review` opens its changes, which also say why a merge failed. */
  z.object({ type: z.literal("openThread"), id: z.string(), review: z.boolean().optional() }),
  /** New events for a thread whose log the webview already has. */
  z.object({ type: z.literal("appendEvents"), threadId: z.string(), events: z.array(ThreadEvent) }),
  /** Agent text as it streams; replaced by the stored message when the item completes. */
  z.object({ type: z.literal("delta"), threadId: z.string(), itemId: z.string(), text: z.string() }),
  /** What the agent is doing right now ("Running pnpm test"), or null when nothing is running. */
  z.object({ type: z.literal("activity"), threadId: z.string(), text: z.string().nullable() }),
  z.object({ type: z.literal("diff"), threadId: z.string(), diff: ThreadDiff.nullable(), error: z.string().nullable() }),
  z.object({
    type: z.literal("mergePreflight"),
    threadId: z.string(),
    checks: z.array(MergeCheck),
    message: z.string(),
  }),
  z.object({ type: z.literal("mergeResult"), threadId: z.string(), result: MergeResult }),
  /** The message that waited, in answer to `takeBack`. It goes back into the box of the page that asked. */
  z.object({ type: z.literal("takenBack"), threadId: z.string(), text: z.string() }),
  z.object({ type: z.literal("cleanup"), candidates: z.array(CleanupCandidate) }),
  z.object({ type: z.literal("openCleanup") }),
  /**
   * How new worktrees are set up, in answer to `loadSetup` and `saveSetup`, and what would suit this
   * project. `answered`: the user has said how, or that they want none.
   */
  z.object({ type: z.literal("setup"), setup: Setup, suggested: Setup, answered: z.boolean() }),
  /** The coordinator chat's whole log, in answer to `loadChat`. */
  z.object({ type: z.literal("chat"), events: z.array(ChatEvent) }),
  z.object({ type: z.literal("appendChat"), events: z.array(ChatEvent) }),
  /** The coordinator's reply as it streams, action block included (see `replyParts`). */
  z.object({ type: z.literal("chatDelta"), itemId: z.string(), text: z.string() }),
  z.object({ type: z.literal("chatActivity"), text: z.string().nullable() }),
]);
export type HostMessage = z.infer<typeof HostMessage>;

const id = z.string().min(1);
const name = z.string().trim().min(1).max(80);
const message = z.string().trim().min(1).max(100_000);

export const WebviewMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready") }),
  z.object({ type: z.literal("refresh") }),
  /** Starts a thread. With a `task`, it is the agent's first message and names the thread unless `name` does. */
  z.object({
    type: z.literal("createThread"),
    agent: AgentId,
    name: name.optional(),
    task: message.optional(),
    model: ModelChoice.nullable().optional(),
    place: Place.optional(),
  }),
  /** Starts a queued thread now, whatever it was waiting for. `setup`: the user's answer, when setting up its copy waits for them. */
  z.object({ type: z.literal("startThread"), id, setup: z.enum(["confirmed", "skip"]).optional() }),
  /** Takes back the message that a thread has not been given yet. */
  z.object({ type: z.literal("takeBack"), id }),
  /** Goes on now with a thread that the plan's limit stopped. */
  z.object({ type: z.literal("resumeThread"), id }),
  /** Whether a thread that the plan's limit stopped goes on by itself. */
  z.object({ type: z.literal("setAutoResume"), id, on: z.boolean() }),
  /** Reads what is left of the plan again, for a page that shows it. */
  z.object({ type: z.literal("loadUsage") }),
  /** Opens what the setup of a thread's copy printed. */
  z.object({ type: z.literal("showSetup"), id }),
  /** From its next message on. Null goes back to the settings. */
  z.object({ type: z.literal("setThreadModel"), id, model: ModelChoice.nullable() }),
  /** Saved in VS Code's settings, so it holds for every project. */
  z.object({ type: z.literal("saveSettings"), settings: Settings.partial() }),
  z.object({ type: z.literal("renameThread"), id, name }),
  /** The user is done with a thread that waits for them, or takes that back. */
  z.object({ type: z.literal("markDone"), id, done: z.boolean() }),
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
  z.object({ type: z.literal("chooseWorktreeFolder") }),
  z.object({ type: z.literal("loadSetup") }),
  /** With nothing in it, it stays as it is, and only counts as answered. */
  z.object({ type: z.literal("saveSetup"), setup: Setup.partial() }),
  z.object({ type: z.literal("sendMessage"), id, text: message }),
  z.object({ type: z.literal("interruptTurn"), id }),
  z.object({ type: z.literal("respondApproval"), id, requestId: z.string().min(1), decision: ApprovalDecision }),
  z.object({ type: z.literal("restartSession"), id }),
  z.object({ type: z.literal("openLogs") }),
  z.object({ type: z.literal("rescanAgents") }),
  z.object({ type: z.literal("loadDiff"), id }),
  /** Opens a file's changes in VS Code's diff editor, at a line of the file as it is now. */
  z.object({ type: z.literal("openDiffFile"), id, path: z.string().min(1), line: z.number().int().positive().optional() }),
  /** Opens all of a thread's changes in one editor. */
  z.object({ type: z.literal("openDiff"), id }),
  z.object({ type: z.literal("mergePreflight"), id }),
  /** Brings the base branch into the thread's copy and has the agent resolve the conflicts. */
  z.object({ type: z.literal("fixConflicts"), id }),
  z.object({
    type: z.literal("mergeThread"),
    id,
    strategy: MergeStrategy,
    message: z.string().trim().min(1).max(MAX_COMMIT_MESSAGE),
    /** Removes the worktree and the branch, and archives the thread. */
    tidy: z.boolean(),
  }),
  z.object({ type: z.literal("listCleanup") }),
  z.object({ type: z.literal("cleanUp"), ids: z.array(id).min(1) }),
  z.object({ type: z.literal("openFolder") }),
  z.object({ type: z.literal("openSourceControl") }),
  /** Makes the open folder a git repository. */
  z.object({ type: z.literal("initRepository") }),
  z.object({ type: z.literal("loadChat") }),
  /** The conversation is on the page now, or no longer. */
  z.object({ type: z.literal("showsChat"), shows: z.boolean() }),
  z.object({ type: z.literal("askCoordinator"), text: message }),
  z.object({ type: z.literal("stopCoordinator") }),
  /** The same two for the coordinator's last turn. */
  z.object({ type: z.literal("resumeCoordinator") }),
  z.object({ type: z.literal("setCoordinatorResume"), on: z.boolean() }),
  /** A new session for the coordinator; the conversation, memory and threads stay. */
  z.object({ type: z.literal("restartCoordinator") }),
  /** Takes back a change that the coordinator made to the memory. */
  z.object({ type: z.literal("undoMemory"), id }),
  z.object({ type: z.literal("takeSuggestion"), id }),
  z.object({ type: z.literal("dismissSuggestion"), id }),
]);
export type WebviewMessage = z.infer<typeof WebviewMessage>;
