import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, lstat, readdir, readFile, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { exists, isAmongFolders } from "./fsutil";

/** Folders and files that tools make and can make again, by name. Losing one loses no work. */
const REBUILDABLE = new Set(
  (
    "node_modules bower_components vendor pods dist build out bin obj target deriveddata coverage __pycache__ venv " +
    ".venv .tox .next .nuxt .output .svelte-kit .turbo .cache .parcel-cache .vite .gradle .dart_tool .nyc_output " +
    ".pytest_cache .mypy_cache .ruff_cache .eslintcache .ds_store thumbs.db"
  ).split(" "),
);
/** The subject of a commit that brings the base branch into a task's branch with its conflicts still in the files. */
const UNRESOLVED = "Agent Coordinator: conflicts to resolve";
/** Finds the first and last marker of a conflict. The one in the middle can also underline a heading. */
const MARKERS = "^(<<<<<<<|>>>>>>>) ";
/** Windows cannot delete a file for as long as a program has it open, which is often a moment. */
const REMOVE = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } as const;
const names = (out: string): string[] => out.split("\0").filter(Boolean);

/**
 * Removes the links and empty folders in a folder, and the folder itself once it is empty. On Windows, git
 * leaves the folder links that pnpm makes when it removes a worktree, and says that all went well.
 * What a link points to is not touched, and neither is a real file.
 */
async function removeLinks(dir: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const file = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) await unlink(file).catch(() => undefined);
    else if (entry.isDirectory()) await removeLinks(file);
  }
  await rmdir(dir).catch(() => undefined);
}

const rebuildable = (file: string): boolean =>
  /\.(tsbuildinfo|pyc)$/i.test(file) || file.split("/").some((part) => REBUILDABLE.has(part.toLowerCase()));

/** The files that setup copied into a worktree, by path, with a hash of what was in them. */
type Copies = Record<string, string>;
const COPIES = "agent-coordinator-copies.json";
const hash = (data: Buffer): string => createHash("sha256").update(data).digest("hex");

/** Whether a file, or a folder with one in it, cannot be made again. Stops at the first one. `file` is its path in `root`. */
async function holdsWork(root: string, file: string, isFolder: boolean, copies: Copies): Promise<boolean> {
  if (rebuildable(file)) return false;
  if (isFolder) {
    for (const e of await readdir(path.join(root, file), { withFileTypes: true })) {
      if (await holdsWork(root, `${file}/${e.name}`, e.isDirectory(), copies)) return true;
    }
    return false;
  }
  // The user has the original of a copy that is still as it was made.
  return !Object.hasOwn(copies, file) || (await readFile(path.join(root, file)).then(hash, () => null)) !== copies[file];
}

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
 * What the extension does with the git CLI. Arguments are passed as an array with no shell, so names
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
    return new Map((await this.worktrees(cwd)).flatMap((w) => (w.branch ? [[w.branch, w.dir] as const] : [])));
  }

  /** The main checkout and every linked worktree, with the branch each has checked out. */
  private async worktrees(cwd: string): Promise<{ dir: string; branch: string | null }[]> {
    // `-z` (git 2.36+) keeps unusual folder names intact; older git separates fields by line.
    // Once `-z` has failed where the plain form works, this git is too old for it: skip the try.
    let out = this.worktreeListZ ? await this.run(cwd, ["worktree", "list", "--porcelain", "-z"]).catch(() => null) : null;
    const sep = out !== null ? "\0" : "\n";
    if (out === null) {
      out = await this.run(cwd, ["worktree", "list", "--porcelain"]);
      this.worktreeListZ = false;
    }
    const found: { dir: string; branch: string | null }[] = [];
    for (const field of out.split(sep)) {
      if (field.startsWith("worktree ")) found.push({ dir: path.normalize(field.slice("worktree ".length)), branch: null });
      else if (field.startsWith("branch refs/heads/")) (found.at(-1) as { branch: string | null }).branch = field.slice("branch refs/heads/".length);
    }
    return found;
  }

  /** Whether `dir` is there and git has it as a worktree. A folder that git only half deleted is not one any more. */
  async hasWorktree(cwd: string, dir: string): Promise<boolean> {
    return (await exists(dir)) && (await isAmongFolders(dir, (await this.worktrees(cwd)).map((w) => w.dir)));
  }

  /** Creates `branch` from `base` and checks it out in a new worktree at `dir`. Leaves neither behind when it fails. */
  async addWorktree(cwd: string, dir: string, branch: string, base: string): Promise<void> {
    const had = await this.branchExists(cwd, branch);
    try {
      await this.makeWorktree(cwd, dir, ["-b", branch, dir, base]);
    } catch (err) {
      if (!had) await this.exec(cwd, ["branch", "-D", branch]).catch(() => undefined);
      throw err;
    }
  }

  /** Checks out an existing branch in a new worktree (used to restore an archived thread). */
  async addWorktreeForBranch(cwd: string, dir: string, branch: string): Promise<void> {
    await this.makeWorktree(cwd, dir, [dir, branch]);
  }

  /** A hook or a filter can fail when git has made the worktree already. What it left would be in the way of the next try. */
  private async makeWorktree(cwd: string, dir: string, args: readonly string[]): Promise<void> {
    const had = await exists(dir);
    try {
      await this.run(cwd, ["worktree", "add", ...args]);
    } catch (err) {
      if (!had) {
        await this.exec(cwd, ["worktree", "remove", "--force", "--force", dir]).catch(() => undefined);
        await rm(dir, REMOVE).catch(() => undefined);
      }
      throw err;
    }
  }

  /** What git ignores in a folder. One where it tracks nothing comes as a whole, with a slash at the end. */
  async ignoredEntries(dir: string): Promise<string[]> {
    const out = await this.run(dir, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "--no-empty-directory", "-z"]);
    return names(out);
  }

  /**
   * Ignored files in a worktree that may be someone's work, such as `.env`, or null when there are
   * none. Installed packages, build output, caches and unchanged copies from the setup do not count.
   */
  async ignoredWork(dir: string): Promise<string | null> {
    const files: string[] = [];
    const copies = await this.copies(dir);
    for (const f of await this.ignoredEntries(dir)) {
      if (await holdsWork(dir, f.replace(/\/$/, ""), f.endsWith("/"), copies)) files.push(f);
    }
    if (!files.length) return null;
    return `${files.slice(0, 3).join(", ")}${files.length > 3 ? ` and ${files.length - 3} more` : ""}`;
  }

  /** Whether git ignores a file, there or not. False for one it tracks. */
  async ignores(dir: string, file: string): Promise<boolean> {
    // The dot keeps a name that starts with a colon from being read as an instruction to git.
    const args = ["check-ignore", "-q", "--", `./${file}`];
    const r = await this.exec(dir, args);
    if (r.code !== 0 && r.code !== 1) throw new GitError(args, r.stderr, r.code);
    return r.code === 0;
  }

  /**
   * Remembers a file as copied into a worktree, to tell later whether it was changed there. Kept in
   * the worktree's part of the `.git` folder: agents cannot write there, and it goes with the worktree.
   */
  async noteCopy(dir: string, file: string, data: Buffer): Promise<void> {
    const list = await this.copiesFile(dir);
    await writeFile(list, JSON.stringify({ ...(await this.copies(dir, list)), [file]: hash(data) }));
  }

  private async copies(dir: string, list?: string): Promise<Copies> {
    try {
      return JSON.parse(await readFile(list ?? (await this.copiesFile(dir)), "utf8")) as Copies;
    } catch {
      return {};
    }
  }

  private async copiesFile(dir: string): Promise<string> {
    return path.resolve(dir, (await this.run(dir, ["rev-parse", "--git-path", COPIES])).trim());
  }

  /**
   * Without `force`, keeps a worktree that has work in ignored files, which git would remove without a word.
   * Some of its folder can be left when a program has a file open: git has let go of the worktree by then.
   */
  async removeWorktree(cwd: string, dir: string, force = false): Promise<void> {
    const work = force ? null : await this.ignoredWork(dir);
    if (work) throw new Error(`It has ignored files that may be yours: ${work}. Move them out, or use Discard to delete them.`);
    try {
      await this.run(cwd, ["worktree", "remove", ...(force ? ["--force", "--force"] : []), dir]);
      await removeLinks(dir);
    } catch (err) {
      // It stops at the first file it cannot delete, and by then it does not know the worktree any more.
      if (await this.hasWorktree(cwd, dir)) throw err;
      await rm(dir, REMOVE).catch(() => undefined);
    }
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
      // The user's own settings can name these otherwise.
      "--src-prefix=a/",
      "--dst-prefix=b/",
      base,
      ...(to ? [to] : []),
      "--",
    ]);
  }

  /** Files in the worktree that git does not track and does not ignore. */
  async untrackedFiles(cwd: string): Promise<string[]> {
    const out = await this.run(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]);
    return names(out);
  }

  /**
   * What stands in the way of committing all of a worktree, or null: an unfinished merge, whose conflicts
   * would be committed with their markers, or a repository in a folder of its own, of which git takes no files.
   */
  async cannotCommit(dir: string): Promise<string | null> {
    const merging = (await this.exec(dir, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])).code === 0;
    if (merging || (await this.run(dir, ["ls-files", "--unmerged"]))) {
      return 'The task\'s copy has a merge that is not finished. Open a terminal there, and commit it or run "git merge --abort".';
    }
    const nested = (await this.untrackedFiles(dir)).filter((f) => f.endsWith("/"));
    return nested.length
      ? `The task's copy has a git repository of its own in ${nested.slice(0, 3).join(", ")}, and its files would not be merged. Delete the .git folder in there, then try again.`
      : null;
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
   * Merges `base` into the branch checked out in `cwd`, which has nothing uncommitted. Conflicts are
   * committed as they are, markers and all, so that whoever resolves them only has to edit files:
   * an agent's sandbox keeps it out of `.git`. `unresolved` tells what is left of them, and
   * `commitResolved` replaces that commit. Returns the files with conflicts.
   */
  async mergeIn(cwd: string, base: string, branch: string): Promise<string[]> {
    const args = ["merge", "--no-ff", "--no-commit", base];
    const merged = await this.exec(cwd, args);
    try {
      const open = names(await this.run(cwd, ["diff", "--name-only", "--diff-filter=U", "-z"]));
      if (merged.code !== 0 && !open.length) throw new GitError(args, merged.stderr || merged.stdout, merged.code);
      if ((await this.exec(cwd, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])).code !== 0) return [];
      if (!open.length) {
        await this.run(cwd, ["commit", "-q", "-m", `Merge ${base} into ${branch}`]);
        return [];
      }
      await this.run(cwd, ["add", "-A"]);
      const marked = names(await this.run(cwd, ["diff", "--cached", "--name-only", "-z", "--text", "-G", MARKERS]));
      const files = [...new Set([...open, ...marked])];
      // No hooks: they are for finished work, and run when this commit is replaced.
      await this.run(cwd, ["commit", "-q", "--no-verify", "-m", UNRESOLVED, "-m", [`at ${Date.now()}`, ...files.map((f) => `\t${f}`)].join("\n")]);
      return open;
    } catch (err) {
      await this.exec(cwd, ["merge", "--abort"]);
      throw err;
    }
  }

  /**
   * The files with conflicts from `mergeIn` that `rev` has not resolved: those that still have markers.
   * One that never had any, as it was deleted on one side or is binary, may be right as it is, but only
   * once an agent has looked: until a turn has completed since (`lastTurn`, in ms), an untouched one counts too.
   */
  async unresolved(cwd: string, base: string, rev: string, lastTurn: number): Promise<string[]> {
    const log = await this.run(cwd, ["log", "--merges", "--fixed-strings", `--grep=${UNRESOLVED}`, "--format=%x00%H%n%B", `${base}..${rev}`]);
    const left = new Set<string>();
    for (const entry of names(log)) {
      const lines = entry.split("\n");
      const files = lines.filter((l) => l.startsWith("\t")).map((l) => l.slice(1));
      if (!files.length) continue;
      const only = ["--", ...files.map((f) => `:(literal)${f}`)];
      const [now, ours, theirs] = await Promise.all([rev, `${lines[0]}^1`, `${lines[0]}^2`].map((r) => this.markers(cwd, r, only)));
      // A file can be about conflicts, and have had markers on either side before.
      for (const [f, n] of now!) if (n > Math.max(ours!.get(f) ?? 0, theirs!.get(f) ?? 0)) left.add(f);
      const at = Number(lines.find((l) => /^at \d+$/.test(l))?.slice(3) ?? 0);
      if (lastTurn > at) continue;
      const touched = names(await this.run(cwd, ["diff", "--name-only", "-z", "--no-renames", lines[0] as string, rev, ...only]));
      for (const f of files) if (!touched.includes(f)) left.add(f);
    }
    return [...left];
  }

  /** How many conflict markers each file has at `rev`, also those that git is told to treat as binary, such as lock files. */
  private async markers(cwd: string, rev: string, only: readonly string[]): Promise<Map<string, number>> {
    const args = ["grep", "--no-color", "--text", "--count", "-z", "-E", "-e", MARKERS, rev, ...only];
    const r = await this.exec(cwd, args);
    if (r.code !== 0 && r.code !== 1) throw new GitError(args, r.stderr, r.code);
    const found = r.stdout.matchAll(/([^\0]+)\0(\d+)\n/g);
    return new Map([...found].map(([, file, n]) => [(file as string).slice(rev.length + 1), Number(n)]));
  }

  /** Commits everything, in place of a commit by `mergeIn` when that is the last one: nobody needs the markers in the history. */
  async commitResolved(cwd: string, message: string, base: string, branch: string): Promise<void> {
    const last = (await this.run(cwd, ["log", "-1", "--format=%s"])).trim();
    if (last !== UNRESOLVED) return this.commitAll(cwd, message);
    await this.run(cwd, ["add", "-A"]);
    await this.run(cwd, ["commit", "-q", "--amend", "-m", `Merge ${base} into ${branch}`]);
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
    return names(out);
  }

  /**
   * What git does not track in the places where `files` would go: at the path itself, or a file
   * where one of its folders has to be. Ignored files count too, as a merge overwrites them silently.
   */
  async untrackedAmong(cwd: string, files: readonly string[]): Promise<string[]> {
    /** Whether each folder on the way is something else than a folder now. A link to one counts: git replaces it. */
    const taken = new Map<string, Promise<boolean>>();
    const blocked = (dir: string): Promise<boolean> => {
      let is = taken.get(dir);
      if (!is) taken.set(dir, (is = lstat(path.join(cwd, dir)).then((s) => !s.isDirectory(), () => false)));
      return is;
    };
    const places = new Set<string>();
    for (const file of files) {
      let place = file;
      for (let at = file.indexOf("/"); at > 0; at = file.indexOf("/", at + 1)) {
        if (!(await blocked(file.slice(0, at)))) continue;
        place = file.slice(0, at);
        break;
      }
      places.add(place);
    }
    const all = [...places];
    const found: string[] = [];
    for (let i = 0; i < all.length; i += 200) {
      const chunk = all.slice(i, i + 200);
      const out = await this.run(cwd, ["--literal-pathspecs", "ls-files", "--others", "-z", "--", ...chunk]);
      found.push(...names(out));
    }
    return found;
  }

  /** The contents of `path` at `rev`, or null when the file does not exist there. */
  async show(cwd: string, rev: string, file: string): Promise<string | null> {
    const r = await this.exec(cwd, ["show", `${rev}:${file.split(path.sep).join("/")}`]);
    return r.code === 0 ? r.stdout : null;
  }
}
