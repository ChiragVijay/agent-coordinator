import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  type AgentId,
  type AgentStatus,
  AppState,
  count,
  type HostMessage,
  type MemoryView,
  type MergeFailure,
  type ModelChoice,
  nameFromTask,
  type RepoState,
  type StorageMode,
  type Thread,
  type ThreadEvent,
  WebviewMessage,
} from "@agent-coordinator/core";
import {
  type AgentAdapter,
  AgentRunner,
  copyStore,
  displayPath,
  exists,
  Git,
  GitError,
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
import { Attention } from "./attention";
import { Coordinator } from "./coordinator";
import { openAllDiffs, openFileDiff } from "./diffView";
import type { Host } from "./host";
import { LiveStream } from "./liveStream";
import { OtherWindows, runningElsewhere } from "./otherWindows";
import { WorktreeCare } from "./worktreeCare";

const EMPTY_MEMORY: MemoryView = { preamble: "", sections: [], proposals: [] };
/** What a new thread shows until its agent is there, so it never looks idle in between. */
const STARTING = "Starting Codex";
/** The note on a turn whose agent was stopped because the project was opened again. */
const RELOAD_REASON = "The agent was stopped when the project was reloaded.";

/** Events that only add a step to a thread's log. */
const STEPS: ReadonlySet<ThreadEvent["type"]> = new Set(["agent-message", "tool-call", "file-change"]);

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
  private repo: RepoState = { ok: false, reason: "Open a folder to start.", fix: "open-folder" };
  /** The sidebar, once VS Code has shown it. */
  private view: vscode.WebviewView | null = null;
  /** Its page is loaded and listening. VS Code drops the page while the sidebar is hidden. */
  private viewReady = false;
  /** What to show the user as soon as the page is there. */
  private waiting: HostMessage[] = [];
  /** The state the page has, to send it only when it changed. */
  private sentState = "";
  /** The state being sent, and the one after it: whoever asks meanwhile gets that one. */
  private sending: Promise<void> = Promise.resolve();
  private sendNext: Promise<void> | null = null;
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
  private readonly postListeners = new Set<(m: HostMessage) => void>();
  private readonly worktrees: WorktreeCare;
  private readonly others: OtherWindows;
  private readonly live = new LiveStream((m) => this.post(m));
  private readonly attention = new Attention(
    (id) => (this.ws?.threads?.has(id) ? this.ws.threads.get(id) : null),
    () => vscode.window.state.focused && this.view?.visible === true,
    (page) => void this.reveal(page),
  );
  /** This window's id in turn leases. Every window on a repository shares its project. */
  private readonly windowId = randomUUID();
  private readonly coordinator: Coordinator;
  private readonly merging = new Set<string>();
  private readonly mergeFailed = new Map<string, MergeFailure>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    readonly log: vscode.LogOutputChannel,
  ) {
    const host: Host = {
      log,
      threads: () => this.ws?.threads ?? null,
      runner: () => this.runner,
      repository: () => (this.git && this.repo.ok ? { git: this.git, root: this.repo.root } : null),
      post: (m) => this.post(m),
      schedulePush: () => this.schedulePush(),
    };
    this.worktrees = new WorktreeCare(host);
    this.others = new OtherWindows(
      host,
      async () => void (await this.loading),
      (ids) => {
        this.worktrees.refreshStats(ids);
        this.worktrees.scheduleMeasure(ids, 5000);
      },
    );
    const version = String((context.extension.packageJSON as { version?: unknown }).version ?? "0.0.0");
    this.codex = new CodexAdapter({
      override: () => vscode.workspace.getConfiguration("agentCoordinator").get<string>("codex.path")?.trim() || null,
      cwd: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
      clientVersion: version,
      log: (line) => log.info(line),
    });
    this.coordinator = new Coordinator({
      agent: { id: this.codex.id, detect: () => this.codexNow(), start: (options) => this.codex.start({ ...options, model: () => modelSetting("coordinator") }) },
      window: this.windowId,
      post: (m) => this.post(m),
      stateChanged: () => this.schedulePush(),
      createThread: (name) => this.createSuggested(name),
      messageThread: (id, text) => this.sendSuggested(id, text),
      changesOf: (id) => this.worktrees.changesOf(id),
      answered: (failed) => this.attention.answered(failed),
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
        } else if (["worktrees", "coordinator", "threads"].some((s) => e.affectsConfiguration(`agentCoordinator.${s}`))) {
          this.schedulePush();
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => void this.reload()),
      // Coming back to this window: pick up what the other windows did meanwhile.
      vscode.window.onDidChangeWindowState((e) => {
        if (e.focused) this.others.schedule(0);
      }),
    );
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
    this.others.reset();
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
    const empty = this.repo.empty && !(await this.git?.hasCommits(this.repo.root));
    this.repo = { ...this.repo, branch: branch ?? "a detached commit (check out a branch first)", empty };
  }

  private async loadInto(
    previous: Workspace | null,
    previousKey: string | null,
    runner: AgentRunner | null,
    keep: () => void,
  ): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder || folder.uri.scheme !== "file") {
      this.repo = { ok: false, reason: "Agent Coordinator works in a folder on this computer.", fix: "open-folder" };
      return;
    }
    const dir = folder.uri.fsPath;
    const git = (this.git ??= await this.openGit());
    // One project per repository, whichever folder of it this window opened: a subfolder or a
    // linked worktree opens the main checkout's project, so every window sees the same threads.
    const top = await git.repoRoot(dir);
    const repoRoot = top ? await git.mainRoot(top) : null;
    this.repo =
      top && repoRoot
        ? { ok: true, root: repoRoot, branch: await git.currentBranch(top).catch(() => "(no commits)"), empty: !(await git.hasCommits(top)) }
        : { ok: false, reason: "This folder needs git before you can chat or start threads.", fix: "init-repository" };

    const config = settings(folder);
    const mode: StorageMode = config.get<string>("storage") === "repo" ? "repo" : "extension";
    const root = await this.storageRoot(mode, repoRoot ?? dir, repoRoot !== null);
    if (!root) {
      this.repo = { ok: false, reason: "VS Code gave this workspace no storage folder.", fix: null };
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
      this.others.watch(root);
      return;
    }
    // Agents run inside the old project's worktrees; they stop (and say why) before it closes.
    await runner?.dispose(RELOAD_REASON);
    this.worktrees.reset();
    this.mergeFailed.clear();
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
    this.others.watch(root);
    if (this.ws.threads) {
      const threads = this.ws.threads;
      this.runner = new AgentRunner(threads, (agent) => this.adapterFor(agent), {
        changed: (id, events) => this.onAgentEvents(id, events),
        delta: (threadId, itemId, text) => this.live.delta(threadId, itemId, text),
        activity: (threadId, text) => this.live.activity(threadId, text),
        failed: (_id, err) => this.notifyError(err),
        defaultModel: () => modelSetting("threads"),
      });
      // Background work: none of it holds up the first render.
      const all = threads.list().map((t) => t.id);
      this.worktrees.refreshStats(all);
      this.worktrees.scheduleMeasure(all);
      void this.worktrees.autoCleanup();
      this.others.schedule(0);
    }
    if (!this.agentsScannedAt && !this.scanning) void this.rescanAgents();
  }

  /**
   * The git that VS Code itself uses. It honours the `git.path` setting and finds git where it is
   * not on PATH (common on Windows with GitHub Desktop or a portable install). Falls back to
   * `git` on PATH when the Git extension is disabled.
   */
  private async openGit(): Promise<Git> {
    const api = await gitApi();
    // The folder became a repository in the Source Control view or a terminal.
    const follow = (repository: GitRepository): void => {
      let head = headOf(repository);
      this.disposables.push(
        repository.state.onDidChange(async () => {
          if (head === (head = headOf(repository))) return;
          // A commit or a checkout, made here or in a terminal.
          await this.loading;
          await this.readBranch();
          this.schedulePush();
        }),
      );
    };
    if (api) {
      api.repositories.forEach(follow);
      this.disposables.push(
        api.onDidOpenRepository(async (repository) => {
          follow(repository);
          await this.loading;
          if (!this.repo.ok) await this.reload();
        }),
      );
    }
    return new Git(api?.git.path || "git");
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
    this.live.stored(threadId, events);
    this.post({ type: "appendEvents", threadId, events });
    this.attention.events(threadId, events);
    // Its changes are being worked on again, so what stood in the way of the merge may be gone.
    if (events.some((e) => e.type === "user-message")) this.mergeFailed.delete(threadId);
    // A step (a message, a command, an edit) adds to the log alone; the state stays as it was sent.
    if (events.some((e) => !STEPS.has(e.type))) this.schedulePush();
    const ended = events.some((e) => e.type === "turn-complete" || e.type === "worktree-restored");
    // Counted at once at the end, so the thread does not say "No changes yet" first.
    if (ended) this.worktrees.refreshStats([threadId], 0);
    else if (events.some((e) => e.type === "file-change")) this.worktrees.refreshStats([threadId]);
    if (ended) this.worktrees.scheduleMeasure([threadId], 5000);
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


  /** memory.md can be edited in any editor; refresh the view when it changes on disk. */
  private watchMemory(file: string): void {
    const pattern = new vscode.RelativePattern(vscode.Uri.file(path.dirname(file)), path.basename(file));
    this.watcher = vscode.workspace.createFileSystemWatcher(pattern);
    const refresh = () => this.schedulePush();
    this.watcher.onDidChange(refresh);
    this.watcher.onDidCreate(refresh);
    this.watcher.onDidDelete(refresh);
  }

  /** Connects the sidebar. VS Code makes a new one when the user moves it. */
  attach(view: vscode.WebviewView): void {
    this.view = view;
    this.viewReady = false;
    const subs = [
      view.webview.onDidReceiveMessage((raw: unknown) => void this.receive(raw)),
      view.onDidChangeVisibility(() => {
        // Messages to a page that is gone would pile up and arrive, stale, at the next one.
        if (!view.visible) this.viewReady = false;
      }),
      view.onDidDispose(() => {
        for (const s of subs) s.dispose();
        if (this.view === view) this.view = null;
      }),
    ];
    this.showBadge();
  }

  /** A page has loaded: give it everything, then what the user was sent here to see. */
  private async greet(): Promise<void> {
    this.viewReady = this.view !== null;
    this.live.rewind();
    this.sentState = "";
    await this.pushState();
    for (const m of this.waiting.splice(0)) this.post(m);
  }

  post(message: HostMessage): void {
    if (this.viewReady) void this.view?.webview.postMessage(message);
    // A page that opens later asks for the rest itself, but nothing else would tell it of an error.
    else if (message.type === "error") this.waiting.push(message);
    for (const l of this.postListeners) l(message);
  }

  /** Opens the sidebar and shows something in it. */
  async reveal(message: HostMessage): Promise<void> {
    await vscode.commands.executeCommand("agentCoordinator.home.focus");
    if (this.viewReady) this.post(message);
    else this.waiting.push(message);
  }

  /** The number of threads waiting for the user, on the sidebar's icon. */
  private showBadge(): void {
    if (!this.view) return;
    const threads = this.ws?.threads;
    const n = threads?.list().filter((t) => t.status === "awaiting-approval" && threads.leases.holds(t.id)).length ?? 0;
    if (n) this.view.badge = { value: n, tooltip: `${count(n, "thread")} waiting for your approval` };
    // VS Code keeps showing the last badge when it is set back to undefined; a zero takes it away.
    else if (this.view.badge) this.view.badge = { value: 0, tooltip: "" };
  }

  /** Lets the extension's tests see what the sidebar would be sent. */
  onDidPost(listener: (m: HostMessage) => void): vscode.Disposable {
    this.postListeners.add(listener);
    return new vscode.Disposable(() => this.postListeners.delete(listener));
  }

  private schedulePush(): void {
    this.pushTimer ??= setTimeout(() => void this.pushState(), 150);
  }

  /** The state a view would be sent now, once any load in progress has finished. */
  async snapshot(): Promise<AppState> {
    await this.loading;
    return this.buildState();
  }

  /**
   * Sends the state as it is from now on. One at a time: it takes a few reads to put together, so
   * an older one could otherwise finish last, and stay on the page.
   */
  pushState(): Promise<void> {
    clearTimeout(this.pushTimer);
    this.pushTimer = undefined;
    this.sendNext ??= this.sending = this.sending.then(() => {
      this.sendNext = null;
      return this.sendState();
    });
    return this.sendNext;
  }

  /** Sends the state if it changed since the page last got it, and someone is there to see it. */
  private async sendState(): Promise<void> {
    await this.loading;
    try {
      this.showBadge();
      if (!this.viewReady && !this.postListeners.size) return;
      const state = await this.buildState();
      const json = JSON.stringify(state);
      if (json === this.sentState) return;
      this.sentState = json;
      this.post({ type: "state", state });
    } catch (err) {
      this.notifyError(err);
    }
  }

  private async buildState(): Promise<AppState> {
    const ws = this.ws;
    const agentState = {
      agents: this.agents,
      agentsScannedAt: this.agentsScannedAt,
      worktreeSettings: this.worktrees.settings(),
      models: { coordinator: modelSetting("coordinator"), threads: modelSetting("threads") },
    };
    if (!ws) {
      return {
        project: null,
        repo: this.repo,
        threads: [],
        memory: EMPTY_MEMORY,
        stats: {},
        worktreeUsage: null,
        elsewhere: [],
        chat: { running: false, elsewhere: false, previous: false },
        merging: [],
        mergeFailed: {},
        ...agentState,
      };
    }
    const threads = ws.threads?.list() ?? [];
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
      memory: await ws.memory.view(),
      stats: ws.threads ? this.worktrees.changes(ws.threads) : {},
      worktreeUsage: ws.threads ? await this.worktrees.usage(ws.threads) : null,
      elsewhere: ws.threads ? await runningElsewhere(ws.threads) : [],
      chat: this.coordinator.state(),
      merging: [...this.merging],
      mergeFailed: Object.fromEntries(this.mergeFailed),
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
        return this.greet();
      case "refresh":
        return this.reload();
      case "openMemoryFile":
        return this.openMemoryFile();
      case "switchStorage":
        return this.switchStorage();
      case "openWorktreeSettings":
        return openSetting("agentCoordinator.worktrees");
      case "openModelSettings":
        return openSetting("agentCoordinator.threads");
      case "setCoordinatorModel":
        return saveModelSetting("coordinator", msg.model);
      case "openLogs":
        return this.log.show(true);
      case "rescanAgents":
        return this.rescanAgents();
      case "openFolder":
        return void (await vscode.commands.executeCommand("workbench.action.files.openFolder"));
      case "initRepository":
        return this.initRepository();
      case "openSourceControl":
        return void (await vscode.commands.executeCommand("workbench.view.scm"));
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
      case "setThreadModel":
        await requireThreads(ws).setModel(msg.id, msg.model);
        return this.pushState();
      case "sendMessage":
        return this.agentRunner().send(msg.id, msg.text);
      case "interruptTurn":
        return this.agentRunner().interrupt(msg.id);
      case "respondApproval":
        return this.agentRunner().respond(msg.id, msg.requestId, msg.decision);
      case "restartSession":
        this.live.activity(msg.id, "Restarting Codex");
        try {
          await this.agentRunner().restart(msg.id);
        } finally {
          this.live.activity(msg.id, null);
        }
        return this.pushState();
      case "loadDiff":
        return this.postDiff(requireThreads(ws), msg.id);
      case "openDiffFile":
        return this.openDiff(requireThreads(ws), msg.id, msg.path, msg.line);
      case "openDiff":
        return this.openDiff(requireThreads(ws), msg.id);
      case "mergePreflight":
        return this.postPreflight(requireThreads(ws), msg.id);
      case "mergeThread":
        return this.merge(requireThreads(ws), msg);
      case "listCleanup":
        return this.worktrees.postCandidates(requireThreads(ws));
      case "cleanUp":
        return this.cleanUp(requireThreads(ws), msg.ids);
      case "loadChat":
      case "askCoordinator":
      case "stopCoordinator":
      case "newChat":
      case "previousChat":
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
      this.worktrees.noteChanges(id, diff);
    } catch (err) {
      this.post({ type: "diff", threadId: id, diff: null, error: err instanceof Error ? err.message : String(err) });
    }
  }

  /** Opens a thread's changes in the editor: one file, at a line if one was clicked, or all of them. */
  private async openDiff(threads: ThreadService, id: string, file?: string, line?: number): Promise<void> {
    if (!this.git || !this.repo.ok) throw new Error("Threads need a git repository.");
    const { root: repoRoot } = this.repo;
    const t = threads.get(id);
    const diff = await threadDiff(this.git, repoRoot, t);
    const worktree = t.worktreePath && (await exists(t.worktreePath)) ? t.worktreePath : null;
    const changes = (diff?.files ?? []).map((f) => ({
      file: f.path,
      oldPath: f.oldPath,
      kind: f.kind,
      base: diff!.base,
      worktree,
      repoRoot,
      branch: t.branch,
    }));
    if (!file) return openAllDiffs(changes, t.name);
    const change = changes.find((c) => c.file === file);
    if (!change) throw new Error(`${file} is not among this thread's changes any more.`);
    await openFileDiff(change, t.name, line);
  }

  private async postPreflight(threads: ThreadService, id: string): Promise<void> {
    if (!this.git || !this.repo.ok) throw new Error("Threads need a git repository.");
    const pre = await threads.preflight(id);
    this.post({ type: "mergePreflight", threadId: id, checks: pre.checks, message: threads.get(id).name });
  }

  private async initRepository(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder || !this.git || this.repo.ok) return this.reload();
    try {
      await this.git.run(folder.uri.fsPath, ["init"]);
    } catch (err) {
      if (err instanceof GitError && err.code === null) throw new Error("Git was not found. Install it from https://git-scm.com, then try again.");
      throw err;
    }
    await this.reload();
  }

  private async merge(threads: ThreadService, msg: Extract<WebviewMessage, { type: "mergeThread" }>): Promise<void> {
    if (this.merging.has(msg.id)) throw new Error("This thread is being merged already.");
    this.merging.add(msg.id);
    this.mergeFailed.delete(msg.id);
    this.post({ type: "busy", busy: true, label: "Merging…" });
    try {
      // A page that opens meanwhile has to know that this cannot be called back.
      await this.pushState();
      // The agent's process runs inside the worktree; it has to go before the worktree can,
      // and an archived thread has no use for it. A turn under way stops the merge instead.
      if (msg.removeWorktree || msg.archive) {
        this.runner?.assertIdle(msg.id, "merging it");
        await this.runner?.stop(msg.id);
      }
      const { result, events } = await threads.merge(msg.id, msg);
      if (events.length) this.post({ type: "appendEvents", threadId: msg.id, events });
      this.post({ type: "mergeResult", threadId: msg.id, result });
      if (result.ok) {
        this.log.info(`merged ${msg.id} into ${result.into} as ${result.commit} (${result.strategy})`);
        this.worktrees.refreshStats([msg.id]);
        this.worktrees.scheduleMeasure([]);
      } else {
        this.log.warn(`could not merge ${msg.id}: ${result.message}${result.output ? `\n${result.output}` : ""}`);
        this.mergeFailed.set(msg.id, result);
        this.attention.mergeFailed(msg.id);
      }
    } finally {
      this.merging.delete(msg.id);
      await this.pushState();
    }
  }

  private async cleanUp(threads: ThreadService, ids: string[]): Promise<void> {
    this.post({ type: "busy", busy: true, label: "Removing worktrees…" });
    const problems = await this.worktrees.cleanUp(threads, ids);
    await this.pushState();
    await this.worktrees.postCandidates(threads);
    if (problems.length) throw new Error(problems.join(" "));
  }

  /**
   * Runs one thread action, then sends the new state and the thread's history. Both are sent
   * even when the action fails, because a failed action can still have changed something
   * (a discard that removed the worktree but could not delete the branch).
   */
  private async runThreadAction(threads: ThreadService, msg: ThreadAction): Promise<void> {
    if (msg.type === "discardThread" && !(await confirmDiscard(threads.get(msg.id)))) return;
    if (msg.type === "createThread") void this.worktrees.warnAtLimit(threads);
    this.post({ type: "busy", busy: true, label: busyLabel(msg.type) });
    // The agent's process runs inside the worktree, which archive and discard may remove.
    if (msg.type === "archiveThread" || msg.type === "discardThread") {
      this.runner?.assertIdle(msg.id, msg.type === "archiveThread" ? "archiving it" : "discarding it");
      await this.runner?.stop(msg.id);
    }
    let threadId = msg.type === "createThread" ? null : msg.id;
    try {
      const thread = await applyThreadAction(threads, msg);
      threadId = thread.id;
      if (msg.type === "createThread" && msg.task) this.live.activityNow(threadId, STARTING);
      if (msg.type === "createThread") this.post({ type: "openThread", id: thread.id });
    } finally {
      if (msg.type !== "renameThread") this.worktrees.scheduleMeasure([]);
      if (threadId && threads.has(threadId) && threads.get(threadId).status === "archived") this.mergeFailed.delete(threadId);
      await this.pushState();
      if (threadId && threads.has(threadId)) await this.postEvents(threads, threadId);
    }
    if (msg.type === "createThread" && msg.task && threadId) {
      // The thread is open by now; its agent takes a moment to start, and shows that there.
      this.post({ type: "busy", busy: false });
      await this.sendFirst(threadId, msg.task);
    }
  }

  /** Creates the thread of a suggestion the user took. They stay in the chat, which shows it. */
  private async createSuggested(name: string): Promise<string> {
    const threads = requireThreads(await this.workspace());
    void this.worktrees.warnAtLimit(threads);
    this.post({ type: "busy", busy: true, label: busyLabel("createThread") });
    try {
      const { id } = await threads.create({ name, agent: "codex" });
      this.live.activityNow(id, STARTING);
      return id;
    } finally {
      this.worktrees.scheduleMeasure([]);
      await this.pushState();
      this.post({ type: "busy", busy: false });
    }
  }

  /** Sends a message to a thread that may have been shown as starting up already. */
  private async sendFirst(id: string, text: string): Promise<void> {
    try {
      await this.agentRunner().send(id, text);
    } catch (err) {
      this.live.activity(id, null);
      throw err;
    }
  }

  /** Sends a suggested message. Fails when the agent did not take it; the thread's log says so too. */
  private async sendSuggested(id: string, text: string): Promise<void> {
    const threads = requireThreads(await this.workspace());
    await this.sendFirst(id, text);
    const { name, note } = threads.get(id);
    if (note && !this.agentRunner().isBusy(id)) throw new Error(`${name} could not take the message. ${note}`);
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
    if (!t.worktreePath) throw new Error("This thread's copy was cleaned up. Restore the thread first.");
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
            ? `The memory will sit in .coordinator/ and can be committed. Event logs stay git-ignored. Worktrees don't move. The old copy is kept.${others}`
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
    this.live.dispose();
    this.attention.dispose();
    this.worktrees.dispose();
    this.others.dispose();
    this.watcher?.dispose();
    for (const d of this.disposables) d.dispose();
    void this.runner?.dispose();
  }
}

/** This folder's settings. Both settings are per folder, so they are always read for one. */
function settings(folder: vscode.WorkspaceFolder): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration("agentCoordinator", folder.uri);
}

type ModelSetting = "coordinator" | "threads";

const modelSettings = () => vscode.workspace.getConfiguration("agentCoordinator", vscode.workspace.workspaceFolders?.[0]?.uri);

function modelSetting(who: ModelSetting): ModelChoice {
  const read = (key: string) => modelSettings().get<string>(`${who}.${key}`)?.trim() || null;
  return { model: read("model"), effort: read("reasoning") };
}

/** Saves for every project, unless this one has a value of its own: then that is the one that counts. */
async function saveModelSetting(who: ModelSetting, choice: ModelChoice): Promise<void> {
  for (const [key, value] of [["model", choice.model], ["reasoning", choice.effort]] as const) {
    const id = `${who}.${key}`;
    const config = modelSettings();
    if ((config.get<string>(id)?.trim() || null) === value) continue;
    const at = config.inspect<string>(id);
    if (at?.workspaceFolderValue !== undefined) await config.update(id, value ?? "", vscode.ConfigurationTarget.WorkspaceFolder);
    else if (at?.workspaceValue !== undefined) await config.update(id, value ?? "", vscode.ConfigurationTarget.Workspace);
    else await config.update(id, value ?? undefined, vscode.ConfigurationTarget.Global);
  }
}

/** The part of VS Code's built-in Git extension API used here. */
interface GitRepository {
  state: { HEAD: { name?: string; commit?: string } | undefined; onDidChange: vscode.Event<void> };
}

interface GitApi {
  git: { path: string };
  repositories: GitRepository[];
  onDidOpenRepository: vscode.Event<GitRepository>;
}

const headOf = ({ state }: GitRepository): string => `${state.HEAD?.name} ${state.HEAD?.commit}`;

async function gitApi(): Promise<GitApi | null> {
  try {
    const ext = vscode.extensions.getExtension<{ getAPI(version: 1): GitApi }>("vscode.git");
    return (ext?.isActive ? ext.exports : await ext?.activate())?.getAPI(1) ?? null;
  } catch {
    return null;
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
      return threads.create({ name: msg.name ?? nameFromTask(msg.task ?? ""), agent: msg.agent, model: msg.model });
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
      detail: `This deletes its copy of the repo${branch}, including any uncommitted or unmerged work. The thread's history is kept.`,
    },
    "Discard",
  );
  return choice === "Discard";
}

function busyLabel(type: ThreadAction["type"]): string {
  switch (type) {
    case "createThread":
      return "Creating the thread…";
    case "archiveThread":
      return "Archiving…";
    case "restoreThread":
      return "Restoring…";
    case "discardThread":
      return "Discarding…";
    default:
      return "Working…";
  }
}
