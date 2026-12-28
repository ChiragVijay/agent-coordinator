import * as vscode from "vscode";

/** What tells that the user may just have installed Codex or signed in to it. */
export type Signs = Pick<typeof vscode.window, "onDidChangeWindowState" | "onDidEndTerminalShellExecution">;

/**
 * Looks for Codex again by itself, for as long as it cannot run: when the user comes back to this
 * window, from the browser they signed in with or another terminal, and when a command about Codex
 * ends in a terminal here, which they never left. Not on a timer, since each look starts Codex.
 * A shell without VS Code's integration does not say when a command ends: there, **Check again** is left.
 */
export function watchForCodex(missing: () => boolean, look: () => void, signs: Signs = vscode.window): vscode.Disposable {
  let focused = vscode.window.state.focused;
  return vscode.Disposable.from(
    signs.onDidChangeWindowState((e) => {
      // It also fires when the user goes idle, which is no coming back.
      const back = e.focused && !focused;
      focused = e.focused;
      if (back && missing()) look();
    }),
    signs.onDidEndTerminalShellExecution((e) => {
      if (/codex/i.test(e.execution.commandLine.value) && missing()) look();
    }),
  );
}
