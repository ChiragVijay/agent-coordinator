import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  AppState,
  type HostMessage,
  type MemoryView,
  type RepoState,
  type StorageMode,
  type Thread,
  WebviewMessage,
} from "@agent-coordinator/core";
import {
  copyStore,
  displayPath,
  Git,
  openWorkspace,
  worktreeRoot,
  type ThreadService,
  type Workspace,
} from "@agent-coordinator/core/node";

const EMPTY_MEMORY: MemoryView = { preamble: "", sections: [], proposals: [] };

/** Webview messages that change one thread (and may touch git). */
type ThreadAction = Extract<
  WebviewMessage,
  {
    type:
      | "createThread"
      | "renameThread"
      | "pauseThread"
      | "resumeThread"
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
  private repo: RepoState = { ok: false, reason: "Open a folder to start." };
  private views = new Set<vscode.Webview>();
  private watcher: vscode.FileSystemWatcher | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private pushTimer: NodeJS.Timeout | undefined;
  private loading: Promise<void> | null = null;
  private git: Git | null = null;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("agentCoordinator.storage") || e.affectsConfiguration("agentCoordinator.worktreesFolder")) {
          void this.reload();
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => void this.reload()),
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
    this.ws = null;
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder || folder.uri.scheme !== "file") {
      this.repo = { ok: false, reason: "Open a local folder to use Agent Coordinator." };
      return;
    }
    const dir = folder.uri.fsPath;
    const git = (this.git ??= new Git(await gitPath()));
    const repoRoot = await git.repoRoot(dir);
    this.repo = repoRoot
      ? { ok: true, root: repoRoot, branch: await git.currentBranch(repoRoot).catch(() => "(no commits)") }
      : { ok: false, reason: "This folder is not a git repository. Memory works; threads need git for their worktrees." };

    const config = settings(folder);
    const mode: StorageMode = config.get<string>("storage") === "repo" ? "repo" : "extension";
    const root = this.storageRoot(mode, dir);
    if (!root) {
      this.repo = { ok: false, reason: "VS Code gave this workspace no storage folder." };
      return;
    }
    const worktrees = repoRoot
      ? worktreeRoot(await git.mainRoot(repoRoot), config.get<string>("worktreesFolder") ?? "", os.homedir())
      : undefined;
    this.ws = await openWorkspace({ root, mode, name: folder.name, repoRoot, worktreeRoot: worktrees, git });
    this.watchMemory(this.ws.store.memoryFile);
  }

  /** The open workspace, once any load in progress has finished. */
  private async workspace(): Promise<Workspace> {
    await this.loading;
    if (!this.ws) throw new Error("No project is open.");
    return this.ws;
  }

  private storageRoot(mode: StorageMode, folder: string): string | null {
    if (mode === "repo") return path.join(folder, ".coordinator");
    return this.context.storageUri?.fsPath ?? null;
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
    if (!ws) return { project: null, repo: this.repo, threads: [], summaries: {}, memory: EMPTY_MEMORY };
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
        return openSetting("agentCoordinator.worktreesFolder");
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
      default:
        return this.runThreadAction(requireThreads(ws), msg);
    }
  }

  /**
   * Runs one thread action, then sends the new state and the thread's history. Both are sent
   * even when the action fails, because a failed action can still have changed something
   * (a discard that removed the worktree but could not delete the branch).
   */
  private async runThreadAction(threads: ThreadService, msg: ThreadAction): Promise<void> {
    if (msg.type === "discardThread" && !(await confirmDiscard(threads.get(msg.id)))) return;
    this.post({ type: "busy", busy: true, label: busyLabel(msg.type) });
    let threadId = msg.type === "createThread" ? null : msg.id;
    try {
      const thread = await applyThreadAction(threads, msg);
      threadId = thread.id;
      if (msg.type === "createThread") this.post({ type: "openThread", id: thread.id });
    } finally {
      await this.pushState();
      if (threadId && threads.has(threadId)) await this.postEvents(threads, threadId);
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
    const targetRoot = this.storageRoot(target, folder.uri.fsPath);
    if (!targetRoot) throw new Error("VS Code gave this workspace no storage folder.");
    const label = target === "repo" ? "the repo (.coordinator/)" : "extension storage (outside the repo)";
    const choice = await vscode.window.showInformationMessage(
      `Move project memory to ${label}?`,
      {
        modal: true,
        detail:
          target === "repo"
            ? "Memory, summaries and handoffs will sit in .coordinator/ and can be committed. Event logs stay git-ignored. Worktrees don't move. The old copy is kept."
            : "Memory will be private to this machine. Worktrees don't move. The .coordinator/ folder is kept; delete it yourself if you no longer want it.",
      },
      "Move",
    );
    if (choice !== "Move") return;
    await copyStore(ws.store.root, targetRoot);
    await settings(folder).update("storage", target, vscode.ConfigurationTarget.WorkspaceFolder);
    // The configuration listener reloads from the new root.
  }

  private notifyError(err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    this.post({ type: "error", message });
    console.error("[Agent Coordinator]", err);
  }

  dispose(): void {
    clearTimeout(this.pushTimer);
    this.watcher?.dispose();
    for (const d of this.disposables) d.dispose();
  }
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
      return threads.create({ name: msg.name, agent: msg.agent });
    case "renameThread":
      return threads.rename(msg.id, msg.name);
    case "pauseThread":
      return threads.pause(msg.id);
    case "resumeThread":
      return threads.resume(msg.id);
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
