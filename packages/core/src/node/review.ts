import { open } from "node:fs/promises";
import * as path from "node:path";
import { addedFileDiff, parseUnifiedDiff, type ThreadDiff } from "../diff";
import { count } from "../ids";
import type { MergeCheck } from "../protocol";
import type { Thread } from "../schema";
import { exists, sameFolder } from "./fsutil";
import type { Git } from "./git";

/** Untracked files larger than this are listed without their contents. */
const MAX_UNTRACKED_BYTES = 512 * 1024;

/**
 * A thread's changes against the commit it forked from: commits on its branch plus anything
 * still uncommitted in its worktree, new files included. Null when there is nothing left to
 * compare (the branch was deleted).
 */
export async function threadDiff(git: Git, repoRoot: string, thread: Thread): Promise<ThreadDiff | null> {
  if (!thread.branch) return null;
  const live = thread.worktreePath !== null && (await exists(thread.worktreePath));
  if (!live && !(await git.branchExists(repoRoot, thread.branch))) return null;
  const cwd = live && thread.worktreePath ? thread.worktreePath : repoRoot;
  const tip = live ? "HEAD" : thread.branch;
  const base = await git.mergeBase(cwd, thread.baseBranch, tip).catch(() => git.revParse(cwd, thread.baseBranch));
  const files = parseUnifiedDiff(await git.diff(cwd, base, live ? undefined : thread.branch));
  if (live) {
    for (const file of await git.untrackedFiles(cwd)) files.push(addedFileDiff(file, await readText(path.join(cwd, file))));
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { base, files };
}

/** A file's text, or null when it is binary or too large to show. */
async function readText(file: string): Promise<string | null> {
  const handle = await open(file, "r").catch(() => null);
  if (!handle) return null;
  try {
    const { size } = await handle.stat();
    if (!size) return "";
    if (size > MAX_UNTRACKED_BYTES) return null;
    const buf = Buffer.alloc(size);
    await handle.read(buf, 0, size, 0);
    return buf.subarray(0, Math.min(size, 8000)).includes(0) ? null : buf.toString("utf8");
  } finally {
    await handle.close();
  }
}

export interface Preflight {
  checks: MergeCheck[];
  /** The checks that must pass before anything is touched (all but the conflict check). */
  blocking: MergeCheck | null;
  conflicts: string[];
  dirty: boolean;
  /** The folder that has the base branch checked out, where the merge lands; null when none does. */
  target: string | null;
}

/**
 * The checks the merge sheet shows. Nothing here changes a file: conflicts are found with
 * `git merge-tree`, which works on commits only.
 */
export async function mergePreflight(
  git: Git,
  repoRoot: string,
  thread: Thread,
  opts: { skip?: readonly string[] } = {},
): Promise<Preflight> {
  const checks: MergeCheck[] = [];
  const base = thread.baseBranch;
  const live = thread.worktreePath !== null && (await exists(thread.worktreePath));

  const idle = thread.status === "idle" || thread.status === "paused";
  checks.push({ label: "The thread is idle", ok: idle, detail: idle ? null : "Wait for the turn to finish, or stop it." });

  const branchOk = thread.branch !== null && (await git.branchExists(repoRoot, thread.branch));
  checks.push({
    label: "The thread's branch exists",
    ok: branchOk,
    detail: branchOk ? null : "The branch was deleted, so there is nothing to merge.",
  });

  // The merge lands where the base branch is checked out: the main folder, or a linked worktree
  // the thread was started from. Never a thread's own worktree, which would bury the merge there.
  const found = (await git.checkouts(repoRoot).catch(() => new Map<string, string>())).get(base) ?? null;
  const skipped = found !== null && (await isAmong(found, [thread.worktreePath, ...(opts.skip ?? [])]));
  // git keeps listing a worktree whose folder was deleted until it is pruned.
  const gone = found !== null && !skipped && !(await exists(found));
  const target = skipped || gone ? null : found;
  const inMain = target !== null && (await sameFolder(target, repoRoot));
  const where = inMain ? "the main folder" : target ?? "";
  checks.push({
    label: target ? `${base} is checked out in ${where}` : `${base} is checked out`,
    ok: target !== null,
    detail: target
      ? null
      : skipped
        ? `${base} is checked out only in a thread's worktree (${found}), where a merge can't land. Switch that worktree to another branch, check ${base} out in the main folder, then merge.`
        : gone
          ? `git still lists ${found} for ${base}, but that folder is gone. Run "git worktree prune", check ${base} out again, then merge.`
          : `No folder has ${base} checked out. Check it out in the main folder first.`,
  });

  const targetChanges = target ? await git.status(target, false).catch(() => []) : [];
  checks.push({
    label: `${base} has no uncommitted changes`,
    ok: targetChanges.length === 0,
    detail: targetChanges.length === 0 ? null : `${count(targetChanges.length, "file")} changed in ${where}. Commit or stash them first.`,
  });

  const dirty = live && thread.worktreePath ? await git.isDirty(thread.worktreePath) : false;
  const ahead = branchOk && thread.branch ? await git.commitsAhead(repoRoot, base, thread.branch).catch(() => 0) : 0;
  checks.push({
    label: "There are changes to merge",
    ok: dirty || ahead > 0,
    detail: dirty || ahead > 0 ? null : `The thread has no changes that ${base} does not already have.`,
  });

  // What the merge would bring in: the branch plus anything not yet committed in the worktree,
  // checked as a throwaway commit so nothing is committed before the checks pass.
  let rev: string | null = branchOk ? thread.branch : null;
  if (rev && dirty && thread.worktreePath) rev = await git.snapshotCommit(thread.worktreePath).catch(() => rev);

  if (rev && target) {
    const added = await git.addedFiles(repoRoot, base, rev).catch(() => []);
    const inTheWay = added.length ? await git.untrackedAmong(target, added).catch(() => []) : [];
    checks.push({
      label: "No untracked files in the way",
      ok: inTheWay.length === 0,
      detail: inTheWay.length
        ? `${inMain ? "The main folder" : target} has ${inTheWay.length === 1 ? "an untracked file" : "untracked files"} the merge would overwrite: ${inTheWay
            .slice(0, 5)
            .join(", ")}${inTheWay.length > 5 ? ` and ${inTheWay.length - 5} more` : ""}. Move or delete ${inTheWay.length === 1 ? "it" : "them"}, then merge.`
        : null,
    });
  }

  const blocking = checks.find((c) => !c.ok) ?? null;

  let conflicts: string[] = [];
  if (rev) {
    const found = await git.mergeConflicts(repoRoot, base, rev);
    conflicts = found ?? [];
    checks.push({
      label: `No conflicts with ${base}`,
      ok: conflicts.length === 0,
      detail:
        found === null
          ? "This git version cannot check ahead of time; the merge stops cleanly if there are conflicts."
          : conflicts.length
            ? `${count(conflicts.length, "file")} conflict: ${conflicts.slice(0, 5).join(", ")}`
            : null,
    });
  }
  return { checks, blocking, conflicts, dirty, target };
}

/** True when `dir` is one of `folders` (nulls are ignored). */
async function isAmong(dir: string, folders: readonly (string | null)[]): Promise<boolean> {
  for (const f of folders) if (f !== null && (await sameFolder(dir, f))) return true;
  return false;
}


/** The commit message the merge sheet starts with: the thread's name. (M3 drafts a fuller one.) */
export function defaultMergeMessage(thread: Thread): string {
  return thread.name;
}
