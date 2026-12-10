import * as vscode from "vscode";
import { Controller } from "./controller";
import { HomeViewProvider } from "./homeView";

export function activate(context: vscode.ExtensionContext): void {
  const controller = new Controller(context);
  const provider = new HomeViewProvider(context.extensionUri, controller);

  const reveal = async (view: "threads" | "memory" | "new-thread") => {
    await vscode.commands.executeCommand(`${HomeViewProvider.viewId}.focus`);
    controller.post({ type: "navigate", view });
  };
  const safely = (fn: () => Promise<void>) => async () => {
    try {
      await fn();
    } catch (err) {
      void vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
    }
  };

  context.subscriptions.push(
    controller,
    vscode.window.registerWebviewViewProvider(HomeViewProvider.viewId, provider, {
      webviewOptions: { retainContextWhenHidden: false },
    }),
    vscode.commands.registerCommand("agentCoordinator.newThread", () => reveal("new-thread")),
    vscode.commands.registerCommand("agentCoordinator.showThreads", () => reveal("threads")),
    vscode.commands.registerCommand("agentCoordinator.showMemory", () => reveal("memory")),
    vscode.commands.registerCommand("agentCoordinator.openMemoryFile", safely(() => controller.openMemoryFile())),
    vscode.commands.registerCommand("agentCoordinator.switchStorage", safely(() => controller.switchStorage())),
    vscode.commands.registerCommand("agentCoordinator.refresh", () => controller.reload()),
  );

  void controller.reload();
}

export function deactivate(): void {}
