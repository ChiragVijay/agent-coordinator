import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, rm } from "node:fs/promises";
import * as os from "node:os";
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
  /** Whether `git worktree list -z` works here (git 2.36+); turned off after it first fails. */
  private worktreeListZ = true;

  constructor(private readonly gitPath = "git") {}

  async run(cwd: string, args: readonly string[], env: Record<string, string> = {}): Promise<string> {
    const r = await this.exec(cwd, args, env);
    if (r.code !== 0) throw new GitError(args, r.stderr || r.stdout, r.code);
    return r.stdout;
  }

  /** Runs git and reports how it exited instead of throwing, for commands where exit 1 is an answer. */
  exec(
    cwd: string,
    args: readonly string[],
    env: Record<string, string> = {},
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      execFile(
        this.gitPath,
        args,
        {
          cwd,
          maxBuffer: 64 * 1024 * 1024,
          windowsHide: true,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true", GIT_MERGE_AUTOEDIT: "no", ...env },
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

  /** The branch checked out in `cwd`, or null when its HEAD is detached. */
  async branchName(cwd: string): Promise<string | null> {
    const r = await this.exec(cwd, ["symbolic-ref", "--short", "-q", "HEAD"]);
    return r.code === 0 ? r.stdout.trim() || null : null;
  }

  /** Whether git knows who commits here. Without a name and an email it refuses to. */
  async knowsUser(cwd: string): Promise<boolean> {
    return (await this.exec(cwd, ["var", "GIT_COMMITTER_IDENT"])).code === 0;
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

  /**
   * The folders where each branch is checked out: the main checkout and every linked worktree,
   * by branch name. A detached checkout has no branch and is left out.
   */
  async checkouts(cwd: string): Promise<Map<string, string>> {
    // `-z` (git 2.36+) keeps unusual folder names intact; older git separates fields by line.
    // Once `-z` has failed where the plain form works, this git is too old for it: skip the try.
    let out = this.worktreeListZ ? await this.run(cwd, ["worktree", "list", "--porcelain", "-z"]).catch(() => null) : null;
    const sep = out !== null ? "\0" : "\n";
    if (out === null) {
      out = await this.run(cwd, ["worktree", "list", "--porcelain"]);
      this.worktreeListZ = false;
    }
    const found = new Map<string, string>();
    let dir: string | null = null;
    for (const field of out.split(sep)) {
      if (field.startsWith("worktree ")) dir = path.normalize(field.slice("worktree ".length));
      else if (field.startsWith("branch refs/heads/") && dir) found.set(field.slice("branch refs/heads/".length), dir);
      else if (field === "") dir = null;
    }
    return found;
  }

  /** Creates `branch` from `base` and checks it out in a new worktree at `dir`. */
  async addWorktree(cwd: string, dir: string, branch: string, base: string): Promise<void> {
    await this.run(cwd, ["worktree", "add", "-b", branch, dir, base]);
  }

  /** Checks out an existing branch in a new worktree (used to restore an archived thread). */
  async addWorktreeForBranch(cwd: string, dir: string, branch: string): Promise<void> {
    await this.run(cwd, ["worktree", "add", dir, branch]);
  }

  /** Git silently removes ignored files even without --force. */
  async hasIgnoredFiles(dir: string): Promise<boolean> {
    return (await this.run(dir, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "--no-empty-directory", "-z"])).length > 0;
  }
  async removeWorktree(cwd: string, dir: string, force = false): Promise<void> {
    if (!force && (await this.hasIgnoredFiles(dir))) throw new Error("The copy contains ignored files. Move them out or use Discard to delete them.");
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

  /**
   * A commit of everything in the worktree, uncommitted and new files included, made without
   * touching the worktree, its index or its branch (through a throwaway index). Nothing points at
   * it, so git drops it in time. Used to check a merge before committing anything.
   */
  async snapshotCommit(cwd: string): Promise<string> {
    const index = path.join(os.tmpdir(), `ac-index-${process.pid}-${randomUUID()}`);
    // The commit is only looked at, never kept, so it needs no real author.
    const env = {
      GIT_INDEX_FILE: index,
      GIT_AUTHOR_NAME: "Agent Coordinator",
      GIT_AUTHOR_EMAIL: "agent-coordinator@localhost",
      GIT_COMMITTER_NAME: "Agent Coordinator",
      GIT_COMMITTER_EMAIL: "agent-coordinator@localhost",
    };
    const step = async (args: string[]) => (await this.run(cwd, args, env)).trim();
    try {
      // Start from a copy of the real index, whose file timestamps spare re-reading every file.
      const real = path.resolve(cwd, (await this.run(cwd, ["rev-parse", "--git-path", "index"])).trim());
      const copied = await copyFile(real, index).then(
        () => true,
        () => false,
      );
      if (!copied) await step(["read-tree", "HEAD"]);
      await step(["add", "-A"]);
      const tree = await step(["write-tree"]);
      return await step(["commit-tree", tree, "-p", "HEAD", "-m", "Merge preview"]);
    } finally {
      await rm(index, { force: true }).catch(() => undefined);
    }
  }

  /** The files `rev` adds since it forked from `base` (renames count as added at their new path). */
  async addedFiles(cwd: string, base: string, rev: string): Promise<string[]> {
    const out = await this.run(cwd, ["-c", "core.quotepath=off", "diff", "--name-only", "-z", "--no-renames", "--diff-filter=A", `${base}...${rev}`]);
    return out.split("\0").filter(Boolean);
  }

  /** Include ignored files too. Git can silently overwrite them during a merge. */
  async untrackedAmong(cwd: string, files: readonly string[]): Promise<string[]> {
    const found: string[] = [];
    for (let i = 0; i < files.length; i += 200) {
      const chunk = files.slice(i, i + 200);
      const out = await this.run(cwd, ["--literal-pathspecs", "ls-files", "--others", "-z", "--", ...chunk]);
      found.push(...out.split("\0").filter(Boolean));
    }
    return found;
  }

  /** The contents of `path` at `rev`, or null when the file does not exist there. */
  async show(cwd: string, rev: string, file: string): Promise<string | null> {
    const r = await this.exec(cwd, ["show", `${rev}:${file.split(path.sep).join("/")}`]);
    return r.code === 0 ? r.stdout : null;
  }
}
