import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach } from "vitest";

const dirs: string[] = [];
afterEach(() => {
  // Retries cover Windows, where a just-exited git can still hold a file open for a moment.
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 5 });
});

export function tempDir(prefix = "ac-"): string {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

export const branches = (repo: string): string[] => git(repo, "branch", "--format=%(refname:short)").trim().split("\n");

/** A repository with one commit on `main`. Its default worktree folder is cleaned up too. */
export function tempRepo(): string {
  const dir = tempDir("ac-repo-");
  dirs.unshift(`${dir}.worktrees`);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "test@example.invalid");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "commit.gpgsign", "false");
  writeFileSync(path.join(dir, "README.md"), "# test\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}
