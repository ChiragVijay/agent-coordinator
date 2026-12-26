import * as vscode from "vscode";

/** How much of a setup's output is kept, in characters. */
const KEEP = 200_000;

interface Log {
  text: string;
  /** Where the user is reading along. VS Code takes no text before it has opened the terminal. */
  view: { terminal: vscode.Terminal; write(text: string): void } | null;
}

/**
 * What the setups of new worktrees print. It can hold secrets, so it stays in memory, and shows in
 * a terminal of its own when the user asks for it. Closing that terminal stops nothing.
 */
export class SetupOutput implements vscode.Disposable {
  private readonly logs = new Map<string, Log>();

  /** A setup starts, for the first time or once more. Returns where its output goes. */
  start(threadId: string): (text: string) => void {
    const log = this.log(threadId);
    log.text = "";
    // Clears a terminal that still shows the last try.
    log.view?.write("\x1bc");
    return (text) => {
      const lines = text.replace(/\r?\n/g, "\r\n");
      log.text = (log.text + lines).slice(-KEEP);
      log.view?.write(lines);
    };
  }

  show(threadId: string, name: string): void {
    const log = this.log(threadId);
    log.view ??= this.open(log, name);
    log.view.terminal.show();
  }

  private open(log: Log, name: string): NonNullable<Log["view"]> {
    const out = new vscode.EventEmitter<string>();
    let ready = false;
    const pty: vscode.Pseudoterminal = {
      onDidWrite: out.event,
      open: () => {
        ready = true;
        out.fire(log.text || "This window has none of the output. Try again to see it.\r\n");
      },
      close: () => {
        log.view = null;
        out.dispose();
      },
    };
    return {
      terminal: vscode.window.createTerminal({ name: `Setup: ${name}`, pty }),
      write: (text) => {
        if (ready) out.fire(text);
      },
    };
  }

  private log(threadId: string): Log {
    let log = this.logs.get(threadId);
    if (!log) this.logs.set(threadId, (log = { text: "", view: null }));
    return log;
  }

  dispose(): void {
    for (const { view } of this.logs.values()) view?.terminal.dispose();
  }
}
