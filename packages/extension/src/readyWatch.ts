import * as vscode from "vscode";

/** What tells that the user may just have installed or updated Codex, or signed in to it. */
export type Signs = Pick<typeof vscode.window, "onDidChangeWindowState" | "onDidEndTerminalShellExecution">;

export interface Lookout {
  /** The look under way, which never fails. */
  looking(): Promise<void> | null;
  /** The last look found no Codex that can run. */
  missing(): boolean;
  look(): void;
}

/**
 * Looks for Codex again by itself, for as long as it cannot run: when the user comes back to this
 * window, from the browser they signed in with or another terminal, and when a command about Codex
 * ends in a terminal here, which they never left. Not on a timer, since each look starts Codex.
 * A shell without VS Code's integration does not say when a command ends: there, **Check again** is left.
 */
export function watchForCodex(codex: Lookout, signs: Signs = vscode.window): vscode.Disposable {
  const again = async (): Promise<void> => {
    // A look under way may have been a moment too early: what it finds says if another is needed.
    await codex.looking();
    if (codex.missing()) codex.look();
  };
  let focused = vscode.window.state.focused;
  return vscode.Disposable.from(
    signs.onDidChangeWindowState((e) => {
      // It also fires when the user goes idle, which is no coming back.
      const back = e.focused && !focused;
      focused = e.focused;
      if (back) void again();
    }),
    signs.onDidEndTerminalShellExecution((e) => {
      if (/codex/i.test(e.execution.commandLine.value)) void again();
    }),
  );
}
