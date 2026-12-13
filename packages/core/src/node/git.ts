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

  async run(cwd: string, args: readonly string[]): Promise<string> {
    const r = await this.exec(cwd, args);
    if (r.code !== 0) throw new GitError(args, r.stderr || r.stdout, r.code);
    return r.stdout;
  }

  /** Runs git and reports how it exited instead of throwing, for commands where exit 1 is an answer. */
  exec(cwd: string, args: readonly string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      execFile(
        this.gitPath,
        args,
        {
          cwd,
          maxBuffer: 64 * 1024 * 1024,
          windowsHide: true,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true", GIT_MERGE_AUTOEDIT: "no" },
        },
        (err, stdout, stderr) => {
          if (!err) return resolve({ code: 0, stdout, stderr });
          const code = (err as { code?: unknown }).code;
          // A string code (ENOENT, ENOBUFS) means git did not run or its output was too big.
          if (typeof code !== "number") return reject(new GitError(args, stderr || err.message, null));
          resolve({ code, stdout, stderr });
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

  async revParse(cwd: string, ref: string): Promise<string> {
    return (await this.run(cwd, ["rev-parse", "--verify", `${ref}^{commit}`])).trim();
  }

  async mergeBase(cwd: string, a: string, b: string): Promise<string> {
    return (await this.run(cwd, ["merge-base", a, b])).trim();
  }

  /**
   * Unified diff from `base` to the working tree of `cwd` (tracked files), or to `to` when it
   * is given. Paths are printed as-is (no octal quoting), with renames detected.
   */
  async diff(cwd: string, base: string, to?: string): Promise<string> {
    return this.run(cwd, [
      "-c",
      "core.quotepath=off",
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--find-renames",
      base,
      ...(to ? [to] : []),
      "--",
    ]);
  }

  /** Files in the worktree that git does not track and does not ignore. */
  async untrackedFiles(cwd: string): Promise<string[]> {
    const out = await this.run(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]);
    return out.split("\0").filter(Boolean);
  }

  /** `git status --porcelain` lines; tracked files only unless `untracked` is set. */
  async status(cwd: string, untracked: boolean): Promise<string[]> {
    const out = await this.run(cwd, ["status", "--porcelain", `--untracked-files=${untracked ? "normal" : "no"}`]);
    return out.split("\n").filter((l) => l.trim().length > 0);
  }

  /** Stages everything in the worktree and commits it. */
  async commitAll(cwd: string, message: string): Promise<void> {
    await this.run(cwd, ["add", "-A"]);
    await this.run(cwd, ["commit", "-q", "-m", message]);
  }

  /**
   * Checks whether merging `branch` into `base` would conflict, without touching any checkout.
   * Returns the conflicted paths, or null when this git is too old to tell (before 2.38).
   */
  async mergeConflicts(cwd: string, base: string, branch: string): Promise<string[] | null> {
    const r = await this.exec(cwd, ["-c", "core.quotepath=off", "merge-tree", "--write-tree", "--name-only", "--no-messages", base, branch]);
    if (r.code === 0) return [];
    if (r.code !== 1) return null;
    // First line is the tree id; the conflicted paths follow, one per line.
    return [...new Set(r.stdout.split("\n").slice(1).map((l) => l.trim()).filter(Boolean))];
  }

  /** The contents of `path` at `rev`, or null when the file does not exist there. */
  async show(cwd: string, rev: string, file: string): Promise<string | null> {
    const r = await this.exec(cwd, ["show", `${rev}:${file.split(path.sep).join("/")}`]);
    return r.code === 0 ? r.stdout : null;
  }
}
