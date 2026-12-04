import * as vscode from "vscode";
import { HomeViewProvider } from "./homeView";

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      HomeViewProvider.viewId,
      new HomeViewProvider(context.extensionUri),
    ),
  );
}

export function deactivate(): void {}
