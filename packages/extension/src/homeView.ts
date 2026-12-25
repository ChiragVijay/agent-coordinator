import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { PRODUCT_NAME } from "@agent-coordinator/core";
import type { Controller } from "./controller";
import { readSettings } from "./settings";

/** Sidebar view that hosts the React webview. All state lives in the Controller. */
export class HomeViewProvider implements vscode.WebviewViewProvider {
  static readonly viewId = "agentCoordinator.home";

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly controller: Controller,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    const webviewRoot = vscode.Uri.joinPath(this.extensionUri, "media", "webview");
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [webviewRoot],
    };
    this.controller.attach(view);
    view.webview.html = this.html(view.webview, webviewRoot);
  }

  private html(webview: vscode.Webview, root: vscode.Uri): string {
    const script = webview.asWebviewUri(vscode.Uri.joinPath(root, "index.js"));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(root, "index.css"));
    const nonce = makeNonce();
    const csp = [
      "default-src 'none'",
      // The diffs colour their code with inline styles. Scripts stay with the nonce.
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `font-src ${webview.cspSource}`,
      `img-src ${webview.cspSource} data:`,
      `script-src 'nonce-${nonce}'`,
    ].join("; ");

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${style.toString()}" />
  <title>${PRODUCT_NAME}</title>
</head>
<body data-look="${readSettings().theme}">
  <div id="root"></div>
  <script type="module" nonce="${nonce}" src="${script.toString()}"></script>
</body>
</html>`;
  }
}

function makeNonce(): string {
  return randomBytes(16).toString("base64url");
}
