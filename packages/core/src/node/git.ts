import { execFile } from "node:child_process";
import * as path from "node:path";

export class GitError extends Error {
  constructor(
    readonly args: readonly string[],
    readonly stderr: string,
    readonly code: number | null,
  ) {
    super(`git ${args.join(" ")} failed${code === null ? "" : ` (exit ${code})`}: ${stderr.trim() || "no output"}`);
  }
}

/**
 * Thin wrapper over the git CLI. Arguments are passed as an array with no shell, so names
 * from the UI can never be interpreted as shell syntax.
 */
export class Git {
  constructor(private readonly gitPath = "git") {}

  run(cwd: string, args: readonly string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(
        this.gitPath,
        args,
        { cwd, maxBuffer: 16 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
        (err, stdout, stderr) => {
          if (err) {
            const code = typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : null;
            reject(new GitError(args, stderr || err.message, code));
          } else {
            resolve(stdout);
          }
        },
      );
    });
  }

  /** The top-level folder of the repository containing `cwd`, or null when it is not in one. */
  async repoRoot(cwd: string): Promise<string | null> {
    try {
      // git prints forward slashes on Windows too (C:/src/app); normalize to the platform's form.
      return path.normalize((await this.run(cwd, ["rev-parse", "--show-toplevel"])).trim());
    } catch {
      return null;
    }
  }

  /**
   * The repository's main checkout. Same as `repoRoot` except inside a linked worktree, where
   * it is the checkout the worktree was made from, so worktrees never nest inside each other.
   */
  async mainRoot(repoRoot: string): Promise<string> {
    try {
      const common = path.resolve(repoRoot, (await this.run(repoRoot, ["rev-parse", "--git-common-dir"])).trim());
      return path.basename(common) === ".git" ? path.dirname(common) : repoRoot;
    } catch {
      return repoRoot;
    }
  }

  async currentBranch(cwd: string): Promise<string> {
    const name = (await this.run(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    return name === "HEAD" ? (await this.run(cwd, ["rev-parse", "--short", "HEAD"])).trim() : name;
  }

  async hasCommits(cwd: string): Promise<boolean> {
    try {
      await this.run(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]);
      return true;
    } catch {
      return false;
    }
  }

  async branchExists(cwd: string, branch: string): Promise<boolean> {
    try {
      await this.run(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
      return true;
    } catch {
      return false;
    }
  }

  /** Creates `branch` from `base` and checks it out in a new worktree at `dir`. */
  async addWorktree(cwd: string, dir: string, branch: string, base: string): Promise<void> {
    await this.run(cwd, ["worktree", "add", "-b", branch, dir, base]);
  }

  /** Checks out an existing branch in a new worktree (used to restore an archived thread). */
  async addWorktreeForBranch(cwd: string, dir: string, branch: string): Promise<void> {
    await this.run(cwd, ["worktree", "add", dir, branch]);
  }

  /** Removes a worktree. Without `force`, git refuses when it has changes, which is what we want. */
  async removeWorktree(cwd: string, dir: string, force = false): Promise<void> {
    await this.run(cwd, ["worktree", "remove", ...(force ? ["--force", "--force"] : []), dir]);
  }

  async pruneWorktrees(cwd: string): Promise<void> {
    await this.run(cwd, ["worktree", "prune"]);
  }

  /** Uncommitted changes, including untracked files, in a worktree. */
  async isDirty(dir: string): Promise<boolean> {
    return (await this.run(dir, ["status", "--porcelain", "--untracked-files=normal"])).trim().length > 0;
  }

  /** Number of commits on `branch` that are not on `base`. */
  async commitsAhead(cwd: string, base: string, branch: string): Promise<number> {
    const out = await this.run(cwd, ["rev-list", "--count", `${base}..${branch}`]);
    return Number.parseInt(out.trim(), 10) || 0;
  }

  async deleteBranch(cwd: string, branch: string, force: boolean): Promise<void> {
    await this.run(cwd, ["branch", force ? "-D" : "-d", branch]);
  }
}
