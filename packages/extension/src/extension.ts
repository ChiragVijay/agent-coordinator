import * as vscode from "vscode";
import type { AppState, HostMessage, ThreadEvent } from "@agent-coordinator/core";
import { Controller } from "./controller";
import { RevisionContentProvider } from "./diffView";
import { HomeViewProvider } from "./homeView";

let controller: Controller | undefined;

/**
 * What `activate` returns. Nothing else uses it: the extension's own tests drive the
 * controller through it the way the sidebar does, since a test cannot click in a webview.
 */
export interface AgentCoordinatorApi {
  /** Handles one message as if the sidebar had sent it. */
  receive(message: unknown): Promise<void>;
  /** The state the sidebar would be shown now. */
  snapshot(): Promise<AppState>;
  /** A thread's stored history. */
  events(threadId: string): Promise<ThreadEvent[]>;
  /** Called with every message the sidebar is sent. */
  onDidPost(listener: (message: HostMessage) => void): vscode.Disposable;
}

export function activate(context: vscode.ExtensionContext): AgentCoordinatorApi {
  const log = vscode.window.createOutputChannel("Agent Coordinator", { log: true });
  const c = new Controller(context, log);
  controller = c;
  const provider = new HomeViewProvider(context.extensionUri, c);

  const reveal = async (view: "threads" | "memory" | "new-thread") => {
    await vscode.commands.executeCommand(`${HomeViewProvider.viewId}.focus`);
    c.post({ type: "navigate", view });
  };
  const safely = (fn: () => Promise<void>) => async () => {
    try {
      await fn();
    } catch (err) {
      void vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  context.subscriptions.push(
    log,
    c,
    vscode.workspace.registerTextDocumentContentProvider(
      RevisionContentProvider.scheme,
      new RevisionContentProvider(() => c.gitClient()),
    ),
    vscode.window.registerWebviewViewProvider(HomeViewProvider.viewId, provider, {
      webviewOptions: { retainContextWhenHidden: false },
    }),
    vscode.commands.registerCommand("agentCoordinator.newThread", () => reveal("new-thread")),
    vscode.commands.registerCommand("agentCoordinator.showThreads", () => reveal("threads")),
    vscode.commands.registerCommand("agentCoordinator.showMemory", () => reveal("memory")),
    vscode.commands.registerCommand("agentCoordinator.openMemoryFile", safely(() => c.openMemoryFile())),
    vscode.commands.registerCommand("agentCoordinator.switchStorage", safely(() => c.switchStorage())),
    vscode.commands.registerCommand("agentCoordinator.refresh", () => c.reload()),
    vscode.commands.registerCommand("agentCoordinator.rescanAgents", () => c.rescanAgents()),
    vscode.commands.registerCommand("agentCoordinator.showLogs", () => log.show(true)),
    vscode.commands.registerCommand("agentCoordinator.cleanUpWorktrees", async () => {
      await vscode.commands.executeCommand(`${HomeViewProvider.viewId}.focus`);
      c.post({ type: "openCleanup" });
    }),
  );

  void c.reload();
  return {
    receive: (m) => c.receive(m),
    snapshot: () => c.snapshot(),
    events: (id) => c.threadEvents(id),
    onDidPost: (listener) => c.onDidPost(listener),
  };
}

/** Ends the agents' processes so none outlive the window. */
export async function deactivate(): Promise<void> {
  await controller?.shutdown();
  controller = undefined;
}
