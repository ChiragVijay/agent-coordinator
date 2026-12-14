import * as path from "node:path";
import * as vscode from "vscode";
import type { Git } from "@agent-coordinator/core/node";

/**
 * Serves a file as it was at a git revision, so a thread's change can open in VS Code's own
 * diff editor. The URI carries the folder to run git in and the revision; nothing is written.
 */
export class RevisionContentProvider implements vscode.TextDocumentContentProvider {
  static readonly scheme = "agent-coordinator-rev";

  constructor(private readonly git: () => Git | null) {}

  static uri(cwd: string, rev: string | null, file: string): vscode.Uri {
    return vscode.Uri.from({
      scheme: RevisionContentProvider.scheme,
      path: `/${file}`,
      query: JSON.stringify({ cwd, rev }),
    });
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const { cwd, rev } = JSON.parse(uri.query) as { cwd: string; rev: string | null };
    const git = this.git();
    if (!git || !rev) return "";
    return (await git.show(cwd, rev, uri.path.slice(1))) ?? "";
  }
}

/** Opens one file of a thread's change in the diff editor: the fork point on the left. */
export async function openFileDiff(opts: {
  file: string;
  oldPath: string | null;
  kind: "add" | "delete" | "update" | "rename";
  base: string;
  /** The live worktree, or null when only the branch is left. */
  worktree: string | null;
  repoRoot: string;
  branch: string | null;
  threadName: string;
}): Promise<void> {
  const left =
    opts.kind === "add"
      ? RevisionContentProvider.uri(opts.repoRoot, null, opts.file)
      : RevisionContentProvider.uri(opts.repoRoot, opts.base, opts.oldPath ?? opts.file);
  const right =
    opts.kind === "delete"
      ? RevisionContentProvider.uri(opts.repoRoot, null, opts.file)
      : opts.worktree
        ? vscode.Uri.file(path.join(opts.worktree, ...opts.file.split("/")))
        : RevisionContentProvider.uri(opts.repoRoot, opts.branch, opts.file);
  await vscode.commands.executeCommand("vscode.diff", left, right, `${opts.file} (${opts.threadName})`, { preview: true });
}
