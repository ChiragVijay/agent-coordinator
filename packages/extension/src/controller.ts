import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  type AgentId,
  type AgentStatus,
  AppState,
  type CleanupPolicy,
  diffStats,
  hasTurnInProgress,
  type DiffStats,
  type HostMessage,
  type MemoryView,
  nameFromTask,
  type RepoState,
  type StorageMode,
  type Thread,
  type ThreadEvent,
  WebviewMessage,
  type WorktreeSettings,
  type WorktreeUsage,
} from "@agent-coordinator/core";
import {
  type AgentAdapter,
  AgentRunner,
  autoCleanupIds,
  cleanupCandidates,
  copyStore,
  defaultMergeMessage,
  displayPath,
  exists,
  folderSize,
  Git,
  openWorkspace,
  projectFolderName,
  threadDiff,
  threadInstructions,
  withInstructions,
  worktreeRoot,
  type ThreadService,
  type Workspace,
} from "@agent-coordinator/core/node";
import { CodexAdapter } from "@agent-coordinator/adapter-codex";
import { Coordinator } from "./coordinator";
import { openFileDiff } from "./diffView";

const EMPTY_MEMORY: MemoryView = { preamble: "", sections: [], proposals: [] };
const GB = 1024 ** 3;
const HOUR = 60 * 60 * 1000;
/** The note on a turn whose agent was stopped because the project was opened again. */
const RELOAD_REASON = "The agent was stopped when the project was reloaded.";

/** How often a window looks at threads another window is running, besides watching their logs. */
const ELSEWHERE_POLL_MS = 5000;

/** Webview messages that change one thread (and may touch git). */
type ThreadAction = Extract<
  WebviewMessage,
  {
    type:
      | "createThread"
      | "renameThread"
      | "archiveThread"
      | "restoreThread"
      | "discardThread";
  }
>;

/**
 * Owns all state for the open workspace and answers the webview. The webview only renders
 * what it is sent and asks for changes; every change happens here, after validation.
 */
export class Controller implements vscode.Disposable {
  private ws: Workspace | null = null;
  /** What the open project was opened from, to tell a refresh from a different project. */
  private wsKey: string | null = null;
  private repo: RepoState = { ok: false, reason: "Open a folder to start." };
  private views = new Set<vscode.Webview>();
  private watcher: vscode.FileSystemWatcher | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private pushTimer: NodeJS.Timeout | undefined;
  private loading: Promise<void> | null = null;
  private git: Git | null = null;

  private readonly codex: CodexAdapter;
  private runner: AgentRunner | null = null;
  private agents: AgentStatus[] = [];
  private agentsScannedAt: string | null = null;
  private scanning: Promise<void> | null = null;
  private rescanQueued: Promise<void> | null = null;
  /** Changes on each thread's branch, computed in the background after turns and merges. */
  private stats = new Map<string, DiffStats>();
  private sizes = new Map<string, number>();
  private sizesAt: string | null = null;
  private measureTimer: NodeJS.Timeout | undefined;
  private cleanupTimer: NodeJS.Timeout | undefined;
  private readonly postListeners = new Set<(m: HostMessage) => void>();
  /** This window's id in turn leases. Every window on a repository shares its project. */
  private readonly windowId = randomUUID();
  private logWatcher: vscode.FileSystemWatcher | undefined;
  private syncTimer: NodeJS.Timeout | undefined;
  private elsewherePoll: NodeJS.Timeout | undefined;
  private syncing: Promise<void> | null = null;
  private syncAgain = false;
  /** Threads whose turn another window is running, as last read. */
  private elsewhere = new Set<string>();
  private readonly coordinator: Coordinator;

  constructor(
    private readonly context: vscode.ExtensionContext,
    readonly log: vscode.LogOutputChannel,
  ) {
    const version = String((context.extension.packageJSON as { version?: unknown }).version ?? "0.0.0");
    this.codex = new CodexAdapter({
      override: () => vscode.workspace.getConfiguration("agentCoordinator").get<string>("codex.path")?.trim() || null,
      clientVersion: version,
      log: (line) => log.info(line),
    });
    this.coordinator = new Coordinator({
      agent: { id: this.codex.id, detect: () => this.codexNow(), start: (options) => this.codex.start(options) },
      window: this.windowId,
      post: (m) => this.post(m),
      stateChanged: () => this.schedulePush(),
      createThread: (name) => this.createSuggested(name),
      messageThread: (id, text) => this.sendSuggested(id, text),
      changesOf: (id) => this.stats.get(id) ?? null,
      failed: (err) => this.notifyError(err),
      log: (line) => log.info(line),
    });
    this.disposables.push(
      this.coordinator,
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("agentCoordinator.storage") || e.affectsConfiguration("agentCoordinator.worktreesFolder")) {
          void this.reload();
        } else if (e.affectsConfiguration("agentCoordinator.codex.path")) {
          void this.rescanAgents();
        } else if (e.affectsConfiguration("agentCoordinator.worktrees")) {
          this.schedulePush();
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => void this.reload()),
      // Coming back to this window: pick up what the other windows did meanwhile.
      vscode.window.onDidChangeWindowState((e) => {
        if (e.focused) this.scheduleSync(0);
      }),
    );
    this.cleanupTimer = setInterval(() => void this.autoCleanup(), HOUR);
  }

  /**
   * Loads (or reloads) the project for the first workspace folder. Reloads run one after
   * another: two overlapping loads would each start a file watcher and could finish out of
   * order, leaving the older project open.
   */
  reload(): Promise<void> {
    const previous = this.loading ?? Promise.resolve();
    this.loading = previous
      .then(() => this.load())
      .catch((err: unknown) => {
        this.ws = null;
        this.notifyError(err);
      });
    return this.loading.then(() => this.pushState());
  }

  private async load(): Promise<void> {
    this.watcher?.dispose();
    this.watcher = undefined;
    this.logWatcher?.dispose();
    this.logWatcher = undefined;
    this.elsewhere.clear();
    const previous = this.ws;
    const previousKey = this.wsKey;
    const runner = this.runner;
    this.runner = null;
    this.ws = null;
    this.wsKey = null;
    // Every way out below either hands the running agents to the new project or stops them.
    let keepRunner = false;
    try {
      await this.loadInto(previous, previousKey, runner, () => (keepRunner = true));
    } finally {
      if (!keepRunner) await runner?.dispose(RELOAD_REASON);
      const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "";
      await this.coordinator.open(this.ws, this.repo.ok ? this.repo.root : folder);
    }
  }

  /** The branch new threads start from, shown on the new-thread form. */
  private async readBranch(): Promise<void> {
    const threads = this.ws?.threads;
    if (!this.repo.ok || !threads) return;
    // On failure, keep the branch read when the window opened (an empty repository has none yet).
    const branch = await threads.startingBranch().catch(() => undefined);
    if (branch === undefined) return;
    this.repo = { ...this.repo, branch: branch ?? "a detached commit (check out a branch first)" };
  }

  private async loadInto(
    previous: Workspace | null,
    previousKey: string | null,
    runner: AgentRunner | null,
    keep: () => void,
  ): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder || folder.uri.scheme !== "file") {
      this.repo = { ok: false, reason: "Open a local folder to use Agent Coordinator." };
      return;
    }
    const dir = folder.uri.fsPath;
    const git = (this.git ??= new Git(await gitPath()));
    // One project per repository, whichever folder of it this window opened: a subfolder or a
    // linked worktree opens the main checkout's project, so every window sees the same threads.
    const top = await git.repoRoot(dir);
    const repoRoot = top ? await git.mainRoot(top) : null;
    this.repo =
      top && repoRoot
        ? { ok: true, root: repoRoot, branch: await git.currentBranch(top).catch(() => "(no commits)") }
        : { ok: false, reason: "This folder is not a git repository. Memory works; threads need git for their worktrees." };

    const config = settings(folder);
    const mode: StorageMode = config.get<string>("storage") === "repo" ? "repo" : "extension";
    const root = await this.storageRoot(mode, repoRoot ?? dir, repoRoot !== null);
    if (!root) {
      this.repo = { ok: false, reason: "VS Code gave this workspace no storage folder." };
      return;
    }
    await this.adoptWorkspaceStore(mode, root, dir);
    const worktrees = repoRoot
      ? worktreeRoot(repoRoot, config.get<string>("worktreesFolder") ?? "", os.homedir())
      : undefined;
    const key = JSON.stringify([root, mode, repoRoot, top, worktrees]);
    if (runner?.hasSessions() && previous?.threads && key === previousKey) {
      // Same project and agents at work (a refresh): keep the threads and their agents running,
      // and read everything else again.
      const opened = await openWorkspace({ root, mode, name: folder.name, repoRoot: null, git });
      this.ws = { ...opened, threads: previous.threads };
      await this.readBranch();
      this.wsKey = key;
      this.runner = runner;
      keep();
      this.watchMemory(this.ws.store.memoryFile);
      this.watchLogs(root);
      return;
    }
    // Agents run inside the old project's worktrees; they stop (and say why) before it closes.
    await runner?.dispose(RELOAD_REASON);
    this.stats.clear();
    this.sizes.clear();
    this.sizesAt = null;
    this.ws = await openWorkspace({
      root,
      mode,
      name: repoRoot ? path.basename(repoRoot) : folder.name,
      repoRoot,
      from: top ?? undefined,
      worktreeRoot: worktrees,
      git,
      window: this.windowId,
    });
    await this.readBranch();
    this.wsKey = key;
    this.watchMemory(this.ws.store.memoryFile);
    this.watchLogs(root);
    if (this.ws.threads) {
      const threads = this.ws.threads;
      this.runner = new AgentRunner(threads, (agent) => this.adapterFor(agent), {
        changed: (id, events) => this.onAgentEvents(id, events),
        delta: (threadId, itemId, text) => this.post({ type: "delta", threadId, itemId, text }),
        activity: (threadId, text) => this.post({ type: "activity", threadId, text }),
        failed: (_id, err) => this.notifyError(err),
      });
      // Background work: none of it holds up the first render.
      void this.refreshStats(threads.list().map((t) => t.id));
      this.scheduleMeasure(0);
      void this.autoCleanup();
      this.scheduleSync(0);
    }
    if (!this.agentsScannedAt && !this.scanning) void this.rescanAgents();
  }

  gitClient(): Git | null {
    return this.git;
  }

  private adapterFor(agent: AgentId): AgentAdapter | null {
    return agent === "codex" ? withInstructions(this.codex, () => this.threadMemory()) : null;
  }

  /** The project memory, which every thread's agent starts with and hears of again when it changes. */
  private async threadMemory(): Promise<string | null> {
    const ws = this.ws;
    return ws && threadInstructions(await ws.memory.view(), ws.store.memoryFile);
  }

  /** Whether Codex can run, looked up now; the views get the same answer. */
  private async codexNow(): Promise<AgentStatus> {
    await this.rescanAgents();
    return this.agents.find((a) => a.agent === "codex") ?? this.codex.detect();
  }

  /** Looks for the agents again (on start, from the command, or when the path setting changes). */
  rescanAgents(): Promise<void> {
    // A scan already under way may have read the old settings: look again once it is done.
    if (this.scanning) {
      this.rescanQueued ??= this.scanning.then(() => {
        this.rescanQueued = null;
        return this.rescanAgents();
      });
      return this.rescanQueued;
    }
    this.scanning ??= (async () => {
      try {
        const codex = await this.codex.detect();
        this.agents = [codex];
        this.agentsScannedAt = new Date().toISOString();
        this.log.info(`agents: codex ${codex.state}${codex.version ? ` ${codex.version}` : ""}${codex.path ? ` at ${codex.path}` : ""}`);
      } catch (err) {
        this.notifyError(err);
      } finally {
        this.scanning = null;
      }
      this.schedulePush();
    })();
    return this.scanning;
  }

  private onAgentEvents(threadId: string, events: ThreadEvent[]): void {
    this.post({ type: "appendEvents", threadId, events });
    this.schedulePush();
    if (events.some((e) => e.type === "file-change" || e.type === "turn-complete" || e.type === "worktree-restored")) {
      void this.refreshStats([threadId]);
      this.scheduleMeasure(5000);
    }
  }

  /** Recomputes the change counts shown in the thread list and the diff bar. */
  private async refreshStats(ids: string[]): Promise<void> {
    const threads = this.ws?.threads;
    if (!threads || !this.git || !this.repo.ok) return;
    const repoRoot = this.repo.root;
    for (const id of ids) {
      if (!threads.has(id)) continue;
      const t = threads.get(id);
      try {
        const diff = t.discarded ? null : await threadDiff(this.git, repoRoot, t);
        if (diff && diff.files.length) this.stats.set(id, diffStats(diff.files));
        else this.stats.delete(id);
      } catch (err) {
        this.log.warn(`could not read changes for ${id}: ${String(err)}`);
      }
    }
    this.schedulePush();
  }

  private scheduleMeasure(delay: number): void {
    clearTimeout(this.measureTimer);
    this.measureTimer = setTimeout(() => void this.measure(), delay);
  }

  /** Measures each worktree's size in the background and caches the result. */
  private async measure(): Promise<void> {
    const threads = this.ws?.threads;
    if (!threads) return;
    const next = new Map<string, number>();
    for (const t of threads.list()) {
      if (!t.worktreePath || !(await exists(t.worktreePath))) continue;
      next.set(t.id, await folderSize(t.worktreePath).catch(() => 0));
    }
    this.sizes = next;
    this.sizesAt = new Date().toISOString();
    this.schedulePush();
  }

  private worktreeSettings(): WorktreeSettings {
    const folder = vscode.workspace.workspaceFolders?.[0];
    const c = vscode.workspace.getConfiguration("agentCoordinator", folder?.uri);
    const cleanup = c.get<string>("worktrees.cleanup");
    return {
      cleanup: (cleanup === "idle" || cleanup === "never" ? cleanup : "onMerge") satisfies CleanupPolicy,
      idleDays: Math.max(1, Math.floor(c.get<number>("worktrees.idleDays") ?? 7)),
      deleteMergedBranches: c.get<boolean>("worktrees.deleteMergedBranches") ?? true,
    };
  }

  private async worktreeUsage(threads: ThreadService): Promise<WorktreeUsage> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    const c = vscode.workspace.getConfiguration("agentCoordinator", folder?.uri);
    let count = 0;
    for (const t of threads.list()) if (t.worktreePath && (await exists(t.worktreePath))) count++;
    const perThread = Object.fromEntries(this.sizes);
    return {
      count,
      bytes: this.sizesAt ? [...this.sizes.values()].reduce((a, b) => a + b, 0) : null,
      perThread,
      maxCount: Math.max(1, Math.floor(c.get<number>("worktrees.maxCount") ?? 8)),
      maxBytes: Math.max(0.5, c.get<number>("worktrees.maxSizeGB") ?? 5) * GB,
      measuredAt: this.sizesAt,
    };
  }

  /** With the "idle" policy, removes worktrees of idle threads (never ones with changes). */
  private async autoCleanup(): Promise<void> {
    const threads = this.ws?.threads;
    const s = this.worktreeSettings();
    if (!threads || s.cleanup !== "idle") return;
    let removed = 0;
    for (const id of autoCleanupIds(threads.list(), s.cleanup, s.idleDays, new Date())) {
      try {
        await this.runner?.stop(id);
        await threads.removeWorktree(id, { reason: "idle", deleteMergedBranch: s.deleteMergedBranches });
        removed++;
      } catch {
        // Kept (changes, or git refused); Clean up now lists it with the reason.
      }
    }
    if (removed) {
      this.log.info(`removed ${removed} idle worktree(s)`);
      this.scheduleMeasure(0);
      this.schedulePush();
    }
  }

  /** The open workspace, once any load in progress has finished. */
  private async workspace(): Promise<Workspace> {
    await this.loading;
    if (!this.ws) throw new Error("No project is open.");
    return this.ws;
  }

  /**
   * Where the project lives. With a repository it is keyed to the main checkout (`folder`), so
   * every window on the repository shares it: `.coordinator/` in the main checkout, or a folder
   * for the repository under the extension's global storage. Without one, the folder's own.
   */
  private async storageRoot(mode: StorageMode, folder: string, isRepo: boolean): Promise<string | null> {
    if (mode === "repo") return path.join(folder, ".coordinator");
    if (!isRepo) return this.context.storageUri?.fsPath ?? null;
    return path.join(this.context.globalStorageUri.fsPath, "projects", await projectFolderName(folder));
  }

  /**
   * Earlier versions kept the project per workspace: in this workspace's own storage folder, or
   * in `.coordinator/` of the folder it opened. Each such project is copied into the shared one
   * once. The copy never overwrites, so threads already there stay, and a marker in the old
   * folder stops it from being copied again.
   */
  private async adoptWorkspaceStore(mode: StorageMode, root: string, folder: string): Promise<void> {
    const old = mode === "extension" ? this.context.storageUri?.fsPath : path.join(folder, ".coordinator");
    if (!old || path.resolve(old) === path.resolve(root)) return;
    if (!(await exists(path.join(old, "project.json")))) return;
    const marker = path.join(old, "moved.txt");
    if (await exists(marker)) return;
    await copyStore(old, root);
    await fs.writeFile(
      marker,
      `This project was copied to ${root}, which every VS Code window on the repository shares.\n`,
    );
    this.log.info(`copied this workspace's project to ${root}, where every window on the repository finds it`);
  }


  /** Thread logs change when another window works on the project; pick those changes up. */
  private watchLogs(root: string): void {
    const pattern = new vscode.RelativePattern(vscode.Uri.file(path.join(root, "threads")), "*.jsonl");
    this.logWatcher = vscode.workspace.createFileSystemWatcher(pattern);
    this.logWatcher.onDidChange((uri) => {
      // This window's own writes (a turn it is running) are already read.
      if (!this.ws?.threads?.leases.holds(path.basename(uri.fsPath, ".jsonl"))) this.scheduleSync(300);
    });
    this.logWatcher.onDidCreate(() => this.scheduleSync(300));
  }

  private scheduleSync(delay: number): void {
    clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => void this.syncOthers(), delay);
  }

  /** Reads what other windows wrote, one pass at a time. */
  syncOthers(): Promise<void> {
    if (this.syncing) {
      this.syncAgain = true;
      return this.syncing;
    }
    this.syncing = (async () => {
      try {
        do {
          this.syncAgain = false;
          await this.syncOnce();
        } while (this.syncAgain);
      } catch (err) {
        this.log.warn(`could not read other windows' changes: ${String(err)}`);
      } finally {
        this.syncing = null;
      }
    })();
    return this.syncing;
  }

  private async syncOnce(): Promise<void> {
    await this.loading;
    const threads = this.ws?.threads;
    if (!threads) return;
    const touched: string[] = [];
    for (const t of threads.list()) {
      const events = await threads.sync(t.id);
      if (!events.length) continue;
      touched.push(t.id);
      this.post({ type: "appendEvents", threadId: t.id, events });
      // This window's agent process has an older copy of the thread; start afresh next time.
      await this.runner?.forget(t.id);
    }
    for (const id of await threads.syncNew()) touched.push(id);
    // A window that was running a turn may have closed: its turn ends here as interrupted.
    for (const { id, events } of await threads.settleOrphans()) {
      touched.push(id);
      this.post({ type: "appendEvents", threadId: id, events });
    }
    const elsewhere = new Set(await runningElsewhere(threads));
    const changed = touched.length > 0 || !sameSet(elsewhere, this.elsewhere);
    this.elsewhere = elsewhere;
    // Watching files misses some changes (network drives, some editors); look every few seconds
    // while another window is at work.
    clearTimeout(this.elsewherePoll);
    if (elsewhere.size) this.elsewherePoll = setTimeout(() => this.scheduleSync(0), ELSEWHERE_POLL_MS);
    if (touched.length) {
      void this.refreshStats(touched);
      this.scheduleMeasure(5000);
    }
    if (changed) this.schedulePush();
  }

  /** memory.md can be edited in any editor; refresh the view when it changes on disk. */
  private watchMemory(file: string): void {
    const pattern = new vscode.RelativePattern(vscode.Uri.file(path.dirname(file)), path.basename(file));
    this.watcher = vscode.workspace.createFileSystemWatcher(pattern);
    const refresh = () => this.schedulePush();
    this.watcher.onDidChange(refresh);
    this.watcher.onDidCreate(refresh);
    this.watcher.onDidDelete(refresh);
  }

  attach(webview: vscode.Webview): vscode.Disposable {
    this.views.add(webview);
    const sub = webview.onDidReceiveMessage((raw: unknown) => void this.receive(raw));
    return new vscode.Disposable(() => {
      sub.dispose();
      this.views.delete(webview);
    });
  }

  post(message: HostMessage): void {
    for (const v of this.views) void v.postMessage(message);
    for (const l of this.postListeners) l(message);
  }

  /** Lets the extension's tests see what the sidebar would be sent. */
  onDidPost(listener: (m: HostMessage) => void): vscode.Disposable {
    this.postListeners.add(listener);
    return new vscode.Disposable(() => this.postListeners.delete(listener));
  }

  private schedulePush(): void {
    clearTimeout(this.pushTimer);
    this.pushTimer = setTimeout(() => void this.pushState(), 150);
  }

  /** The state a view would be sent now, once any load in progress has finished. */
  async snapshot(): Promise<AppState> {
    await this.loading;
    return this.buildState();
  }

  async pushState(): Promise<void> {
    await this.loading;
    try {
      this.post({ type: "state", state: await this.buildState() });
    } catch (err) {
      this.notifyError(err);
    }
  }

  private async buildState(): Promise<AppState> {
    const ws = this.ws;
    const agentState = {
      agents: this.agents,
      agentsScannedAt: this.agentsScannedAt,
      worktreeSettings: this.worktreeSettings(),
    };
    if (!ws) {
      return {
        project: null,
        repo: this.repo,
        threads: [],
        summaries: {},
        memory: EMPTY_MEMORY,
        stats: {},
        worktreeUsage: null,
        elsewhere: [],
        chat: { running: false, elsewhere: false },
        ...agentState,
      };
    }
    const threads = ws.threads?.list() ?? [];
    const summaries: Record<string, string> = {};
    for (const t of threads) {
      const s = await ws.store.readSummary(t.id);
      if (s) summaries[t.id] = s;
    }
    return AppState.parse({
      project: {
        name: ws.project.name,
        storageMode: ws.store.mode,
        root: ws.store.root,
        worktrees:
          ws.threads && this.repo.ok
            ? {
                path: ws.threads.worktreeRoot,
                label: displayPath(ws.threads.worktreeRoot, { repoRoot: this.repo.root, home: os.homedir() }),
              }
            : null,
      },
      repo: this.repo,
      threads,
      summaries,
      memory: await ws.memory.view(),
      stats: Object.fromEntries([...this.stats].filter(([id]) => ws.threads?.has(id))),
      worktreeUsage: ws.threads ? await this.worktreeUsage(ws.threads) : null,
      elsewhere: ws.threads ? await runningElsewhere(ws.threads) : [],
      chat: await this.coordinator.state(),
      ...agentState,
    });
  }

  /** Handles one message from a view; resolves once it has been dealt with. */
  async receive(raw: unknown): Promise<void> {
    const parsed = WebviewMessage.safeParse(raw);
    if (!parsed.success) {
      this.post({ type: "error", message: "The view sent a message this version does not understand." });
      return;
    }
    try {
      await this.handle(parsed.data);
    } catch (err) {
      this.notifyError(err);
    } finally {
      this.post({ type: "busy", busy: false });
    }
  }

  private async handle(msg: WebviewMessage): Promise<void> {
    switch (msg.type) {
      case "ready":
        return this.pushState();
      case "refresh":
        return this.reload();
      case "openMemoryFile":
        return this.openMemoryFile();
      case "switchStorage":
        return this.switchStorage();
      case "openWorktreeSettings":
        return openSetting("agentCoordinator.worktrees");
      case "openLogs":
        return this.log.show(true);
      case "rescanAgents":
        return this.rescanAgents();
    }

    const ws = await this.workspace();
    switch (msg.type) {
      case "saveSection":
        await ws.memory.writeSection(msg.heading, msg.body, "user");
        return this.pushState();
      case "addSection":
        await ws.memory.addSection(msg.heading);
        return this.pushState();
      case "acceptProposal":
        await ws.memory.acceptProposal(msg.id);
        return this.pushState();
      case "dismissProposal":
        await ws.memory.dismissProposal(msg.id);
        return this.pushState();
      case "loadEvents":
        return this.postEvents(requireThreads(ws), msg.id);
      case "openWorktree":
        return this.openWorktree(requireThreads(ws).get(msg.id), msg.newWindow);
      case "sendMessage":
        return this.agentRunner().send(msg.id, msg.text);
      case "interruptTurn":
        return this.agentRunner().interrupt(msg.id);
      case "respondApproval":
        return this.agentRunner().respond(msg.id, msg.requestId, msg.decision);
      case "restartSession":
        this.post({ type: "activity", threadId: msg.id, text: "Restarting Codex" });
        try {
          await this.agentRunner().restart(msg.id);
        } finally {
          this.post({ type: "activity", threadId: msg.id, text: null });
        }
        return this.pushState();
      case "loadDiff":
        return this.postDiff(requireThreads(ws), msg.id);
      case "openDiffFile":
        return this.openDiffFile(requireThreads(ws), msg.id, msg.path);
      case "mergePreflight":
        return this.postPreflight(requireThreads(ws), msg.id);
      case "mergeThread":
        return this.merge(requireThreads(ws), msg);
      case "listCleanup":
        return this.postCleanup(requireThreads(ws));
      case "cleanUp":
        return this.cleanUp(requireThreads(ws), msg.ids);
      case "loadChat":
      case "askCoordinator":
      case "stopCoordinator":
      case "newChat":
      case "takeSuggestion":
      case "dismissSuggestion":
        return this.coordinator.handle(msg);
      default:
        return this.runThreadAction(requireThreads(ws), msg);
    }
  }

  private agentRunner(): AgentRunner {
    if (!this.runner) throw new Error("Threads need a git repository for their worktrees.");
    return this.runner;
  }

  private async postDiff(threads: ThreadService, id: string): Promise<void> {
    if (!this.git || !this.repo.ok) throw new Error("Threads need a git repository.");
    try {
      const diff = await threadDiff(this.git, this.repo.root, threads.get(id));
      this.post({ type: "diff", threadId: id, diff, error: null });
      if (diff?.files.length) this.stats.set(id, diffStats(diff.files));
    } catch (err) {
      this.post({ type: "diff", threadId: id, diff: null, error: err instanceof Error ? err.message : String(err) });
    }
  }

  private async openDiffFile(threads: ThreadService, id: string, file: string): Promise<void> {
    if (!this.git || !this.repo.ok) throw new Error("Threads need a git repository.");
    const t = threads.get(id);
    const diff = await threadDiff(this.git, this.repo.root, t);
    const f = diff?.files.find((x) => x.path === file);
    if (!diff || !f) throw new Error(`${file} is no longer part of this thread's changes.`);
    const live = t.worktreePath && (await exists(t.worktreePath)) ? t.worktreePath : null;
    await openFileDiff({
      file: f.path,
      oldPath: f.oldPath,
      kind: f.kind,
      base: diff.base,
      worktree: live,
      repoRoot: this.repo.root,
      branch: t.branch,
      threadName: t.name,
    });
  }

  private async postPreflight(threads: ThreadService, id: string): Promise<void> {
    if (!this.git || !this.repo.ok) throw new Error("Threads need a git repository.");
    const pre = await threads.preflight(id);
    this.post({ type: "mergePreflight", threadId: id, checks: pre.checks, message: defaultMergeMessage(threads.get(id)) });
  }

  private async merge(threads: ThreadService, msg: Extract<WebviewMessage, { type: "mergeThread" }>): Promise<void> {
    this.post({ type: "busy", busy: true, label: "Merging…" });
    try {
      // The agent's process runs inside the worktree; it has to go before the worktree can,
      // and an archived thread has no use for it. A turn under way stops the merge instead.
      if (msg.removeWorktree || msg.archive) {
        this.assertNotWorking(threads, msg.id, "merging it");
        await this.runner?.stop(msg.id);
      }
      const { result, events } = await threads.merge(msg.id, msg);
      if (events.length) this.post({ type: "appendEvents", threadId: msg.id, events });
      this.post({ type: "mergeResult", threadId: msg.id, result });
      if (result.ok) {
        this.log.info(`merged ${msg.id} into ${result.into} as ${result.commit} (${result.strategy})`);
        void this.refreshStats([msg.id]);
        this.scheduleMeasure(0);
      }
    } finally {
      await this.pushState();
    }
  }

  private async postCleanup(threads: ThreadService): Promise<void> {
    if (!this.git) throw new Error("Threads need a git repository.");
    const s = this.worktreeSettings();
    const candidates = await cleanupCandidates(this.git, threads.list(), {
      idleDays: s.idleDays,
      now: new Date(),
      sizes: Object.fromEntries(this.sizes),
      exists,
    });
    this.post({ type: "cleanup", candidates });
  }

  private async cleanUp(threads: ThreadService, ids: string[]): Promise<void> {
    this.post({ type: "busy", busy: true, label: "Removing worktrees…" });
    const s = this.worktreeSettings();
    const problems: string[] = [];
    for (const id of ids) {
      try {
        this.assertNotWorking(threads, id, "removing its worktree");
        await this.runner?.stop(id);
        await threads.removeWorktree(id, { reason: "cleanup", deleteMergedBranch: s.deleteMergedBranches });
      } catch (err) {
        problems.push(err instanceof Error ? err.message : String(err));
      }
    }
    await this.measure();
    await this.pushState();
    await this.postCleanup(threads);
    if (problems.length) throw new Error(problems.join(" "));
  }

  /**
   * Runs one thread action, then sends the new state and the thread's history. Both are sent
   * even when the action fails, because a failed action can still have changed something
   * (a discard that removed the worktree but could not delete the branch).
   */
  private async runThreadAction(threads: ThreadService, msg: ThreadAction): Promise<void> {
    if (msg.type === "discardThread" && !(await confirmDiscard(threads.get(msg.id)))) return;
    if (msg.type === "createThread") await this.checkLimits(threads);
    this.post({ type: "busy", busy: true, label: busyLabel(msg.type) });
    // The agent's process runs inside the worktree, which archive and discard may remove.
    if (msg.type === "archiveThread" || msg.type === "discardThread") {
      this.assertNotWorking(threads, msg.id, msg.type === "archiveThread" ? "archiving it" : "discarding it");
      await this.runner?.stop(msg.id);
    }
    let threadId = msg.type === "createThread" ? null : msg.id;
    try {
      const thread = await applyThreadAction(threads, msg);
      threadId = thread.id;
      if (msg.type === "createThread") this.post({ type: "openThread", id: thread.id });
    } finally {
      if (msg.type !== "renameThread") this.scheduleMeasure(0);
      await this.pushState();
      if (threadId && threads.has(threadId)) await this.postEvents(threads, threadId);
    }
    if (msg.type === "createThread" && msg.task && threadId) {
      // The thread is open by now; its agent takes a moment to start, and shows that there.
      this.post({ type: "busy", busy: false });
      await this.agentRunner().send(threadId, msg.task);
    }
  }

  /** Creates the thread of a suggestion the user took. They stay in the chat, which shows it. */
  private async createSuggested(name: string): Promise<string> {
    const threads = requireThreads(await this.workspace());
    await this.checkLimits(threads);
    this.post({ type: "busy", busy: true, label: busyLabel("createThread") });
    try {
      return (await threads.create({ name, agent: "codex" })).id;
    } finally {
      this.scheduleMeasure(0);
      await this.pushState();
      this.post({ type: "busy", busy: false });
    }
  }

  /** Sends a suggested message. Fails when the agent did not take it; the thread's log says so too. */
  private async sendSuggested(id: string, text: string): Promise<void> {
    const threads = requireThreads(await this.workspace());
    await this.agentRunner().send(id, text);
    const { name, note } = threads.get(id);
    if (note && !this.agentRunner().isBusy(id)) throw new Error(`${name} could not take the message. ${note}`);
  }

  /** Refuses before anything is stopped, so a refused action never cuts a turn short. */
  private assertNotWorking(threads: ThreadService, id: string, action: string): void {
    const t = threads.get(id);
    if (hasTurnInProgress(t) || this.runner?.isBusy(id)) {
      throw new Error(`${t.name} is working. Stop its turn before ${action}.`);
    }
  }

  /** New threads wait at the worktree limits until the user cleans up or raises them. */
  private async checkLimits(threads: ThreadService): Promise<void> {
    const u = await this.worktreeUsage(threads);
    if (u.count >= u.maxCount) {
      throw new Error(`This project already has ${u.count} worktrees, its limit. Clean up worktrees or raise the limit to start another thread.`);
    }
    if (u.bytes !== null && u.bytes >= u.maxBytes) {
      throw new Error("Thread worktrees have reached this project's disk limit. Clean up worktrees or raise the limit to start another thread.");
    }
  }

  private async postEvents(threads: ThreadService, threadId: string): Promise<void> {
    const { records, skipped } = await threads.events(threadId);
    this.post({ type: "events", threadId, events: records, skipped });
  }

  async openMemoryFile(): Promise<void> {
    const ws = await this.workspace();
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(ws.store.memoryFile));
    await vscode.window.showTextDocument(doc, { preview: false });
  }

  private async openWorktree(t: Thread, newWindow: boolean): Promise<void> {
    if (!t.worktreePath) throw new Error("This thread has no worktree. Restore it first.");
    if (newWindow) {
      await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(t.worktreePath), {
        forceNewWindow: true,
      });
    } else {
      // Opens a shell in the worktree; it runs nothing by itself.
      vscode.window.createTerminal({ name: `Thread: ${t.name}`, cwd: t.worktreePath }).show();
    }
  }

  /** Moves memory and threads to the other storage mode after the user confirms. */
  async switchStorage(): Promise<void> {
    const ws = await this.workspace();
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) throw new Error("No project is open.");
    const target: StorageMode = ws.store.mode === "extension" ? "repo" : "extension";
    const targetRoot = await this.storageRoot(target, this.repo.ok ? this.repo.root : folder.uri.fsPath, this.repo.ok);
    if (!targetRoot) throw new Error("VS Code gave this workspace no storage folder.");
    // Another window running a turn keeps writing to the old location; a copy taken now would
    // miss the end of that turn, and the two would drift apart.
    // Checked again after the dialog, in case a turn started while it was open.
    const assertNoneElsewhere = async () => {
      if (ws.threads && (await runningElsewhere(ws.threads)).length) {
        throw new Error("A thread is working in another VS Code window. Switch storage once it finishes there.");
      }
    };
    await assertNoneElsewhere();
    const label = target === "repo" ? "the repo (.coordinator/)" : "extension storage (outside the repo)";
    const others =
      " Other VS Code windows on this repository (a subfolder or a worktree) keep using the old location until you switch them too, so their threads won't show here.";
    const choice = await vscode.window.showInformationMessage(
      `Move project memory to ${label}?`,
      {
        modal: true,
        detail:
          target === "repo"
            ? `Memory, summaries and handoffs will sit in .coordinator/ and can be committed. Event logs stay git-ignored. Worktrees don't move. The old copy is kept.${others}`
            : `Memory will be private to this machine. Worktrees don't move. The .coordinator/ folder is kept; delete it yourself if you no longer want it.${others}`,
      },
      "Move",
    );
    if (choice !== "Move") return;
    await assertNoneElsewhere();
    await copyStore(ws.store.root, targetRoot);
    await settings(folder).update("storage", target, vscode.ConfigurationTarget.WorkspaceFolder);
    // The configuration listener reloads from the new root.
  }

  private notifyError(err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    this.post({ type: "error", message });
    console.error("[Agent Coordinator]", err);
  }

  /** Ends every agent process; called when the extension deactivates. */
  async shutdown(): Promise<void> {
    await Promise.all([
      this.runner?.dispose("VS Code closed while this turn was running."),
      this.coordinator.close("VS Code closed before the answer was finished."),
    ]);
    this.runner = null;
  }

  /** The thread's stored history, for the extension's tests. */
  async threadEvents(id: string): Promise<ThreadEvent[]> {
    const ws = await this.workspace();
    return (await requireThreads(ws).events(id)).records;
  }

  dispose(): void {
    clearTimeout(this.pushTimer);
    clearTimeout(this.measureTimer);
    clearInterval(this.cleanupTimer);
    clearTimeout(this.syncTimer);
    clearTimeout(this.elsewherePoll);
    this.watcher?.dispose();
    this.logWatcher?.dispose();
    for (const d of this.disposables) d.dispose();
    void this.runner?.dispose();
  }
}

async function runningElsewhere(threads: ThreadService): Promise<string[]> {
  const ids: string[] = [];
  for (const t of threads.list()) if (await threads.runningElsewhere(t.id)) ids.push(t.id);
  return ids;
}

function sameSet(a: Set<string>, b: Set<string>): boolean {
  return a.size === b.size && [...a].every((x) => b.has(x));
}

/** This folder's settings. Both settings are per folder, so they are always read for one. */
function settings(folder: vscode.WorkspaceFolder): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration("agentCoordinator", folder.uri);
}

/** The part of VS Code's built-in Git extension API used here. */
interface GitExtension {
  getAPI(version: 1): { git: { path: string } };
}

/**
 * The git executable VS Code itself uses. It honours the `git.path` setting and finds git where
 * it is not on PATH (common on Windows with GitHub Desktop or a portable install). Falls back
 * to `git` on PATH when the Git extension is disabled.
 */
async function gitPath(): Promise<string> {
  try {
    const ext = vscode.extensions.getExtension<GitExtension>("vscode.git");
    const api = (ext?.isActive ? ext.exports : await ext?.activate())?.getAPI(1);
    return api?.git.path || "git";
  } catch {
    return "git";
  }
}

async function openSetting(id: string): Promise<void> {
  await vscode.commands.executeCommand("workbench.action.openSettings", id);
}

function requireThreads(ws: Workspace): ThreadService {
  if (!ws.threads) throw new Error("Threads need a git repository for their worktrees.");
  return ws.threads;
}

function applyThreadAction(threads: ThreadService, msg: ThreadAction): Promise<Thread> {
  switch (msg.type) {
    case "createThread":
      return threads.create({ name: msg.name ?? nameFromTask(msg.task ?? ""), agent: msg.agent });
    case "renameThread":
      return threads.rename(msg.id, msg.name);
    case "archiveThread":
      return threads.archive(msg.id);
    case "restoreThread":
      return threads.restore(msg.id);
    case "discardThread":
      return threads.discard(msg.id);
  }
}

/** Discard is the one destructive action, so it always asks in a modal first. */
async function confirmDiscard(t: Thread): Promise<boolean> {
  const branch = t.branch ? ` and the branch ${t.branch}` : "";
  const choice = await vscode.window.showWarningMessage(
    `Discard "${t.name}"?`,
    {
      modal: true,
      detail: `This deletes the worktree${branch}, including any uncommitted or unmerged work. The thread's history is kept.`,
    },
    "Discard",
  );
  return choice === "Discard";
}

function busyLabel(type: ThreadAction["type"]): string {
  switch (type) {
    case "createThread":
      return "Creating worktree…";
    case "archiveThread":
      return "Archiving…";
    case "restoreThread":
      return "Restoring worktree…";
    case "discardThread":
      return "Discarding…";
    default:
      return "Working…";
  }
}
