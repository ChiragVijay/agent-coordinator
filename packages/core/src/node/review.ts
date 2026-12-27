import { open } from "node:fs/promises";
import * as path from "node:path";
import { addedFileDiff, parseUnifiedDiff, type ThreadDiff } from "../diff";
import { count } from "../ids";
import type { MergeCheck } from "../protocol";
import type { Thread } from "../schema";
import { exists, isAmongFolders, sameFolder } from "./fsutil";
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
    const stat = await handle.stat();
    const { size } = stat;
    // git lists a repository inside the worktree as one entry, its folder.
    if (!stat.isFile()) return null;
    if (!size) return "";
    if (size > MAX_UNTRACKED_BYTES) return null;
    const buf = Buffer.alloc(size);
    await handle.read(buf, 0, size, 0);
    return buf.subarray(0, Math.min(size, 8000)).includes(0) ? null : buf.toString("utf8");
  } finally {
    await handle.close();
  }
}

/** What an agent is asked once the base branch is in its copy with conflicts in these files (see `Git.mergeIn`). */
export const resolveConflicts = (base: string, files: readonly string[]): string =>
  `${base} has been merged into this task, and these files have conflicts:\n\n${files.map((f) => `- ${f}`).join("\n")}\n\n` +
  "Edit them so that the changes of both sides work together, and leave no conflict markers. A file without markers was deleted on one side, or is binary: decide what should become of it. " +
  "The merge is committed already, so only edit files: do not merge, stage, commit or stash.";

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
  opts: { skip?: readonly (string | null)[]; lastTurn?: number } = {},
): Promise<Preflight> {
  const checks: MergeCheck[] = [];
  const base = thread.baseBranch;
  const live = thread.worktreePath !== null && (await exists(thread.worktreePath));

  const idle = thread.status === "idle" && !thread.queued && !thread.merged;
  checks.push({
    label: "The task is idle",
    ok: idle,
    detail: idle ? null : thread.merged ? "This task was already merged." : "Wait for it to finish, or stop it.",
  });
  if (live && thread.worktreePath && thread.branch) {
    const ok = (await git.branchName(thread.worktreePath)) === thread.branch;
    checks.push({ label: "The task's branch is checked out", ok, detail: ok ? null : `Check out ${thread.branch} in the task's copy before merging.` });
  }

  const stuck = live && thread.worktreePath ? await git.cannotCommit(thread.worktreePath) : null;
  if (stuck) checks.push({ label: "The task's copy can be committed", ok: false, detail: stuck });

  const branchOk = thread.branch !== null && (await git.branchExists(repoRoot, thread.branch));
  checks.push({
    label: "The task's branch exists",
    ok: branchOk,
    detail: branchOk ? null : "The branch was deleted, so there is nothing to merge.",
  });

  // The merge lands where the base branch is checked out: the main folder, or a linked worktree
  // the thread was started from. Never a thread's own worktree, which would bury the merge there.
  const found = (await git.checkouts(repoRoot).catch(() => new Map<string, string>())).get(base) ?? null;
  let target: string | null = null;
  let missing = `No folder has ${base} checked out. Check it out in the main folder first.`;
  if (found !== null && (await isAmongFolders(found, [thread.worktreePath, ...(opts.skip ?? [])]))) {
    missing = `${base} is checked out only in a task's worktree (${found}), where a merge can't land. Switch that worktree to another branch, check ${base} out in the main folder, then merge.`;
  } else if (found !== null && !(await exists(found))) {
    // git keeps listing a worktree whose folder was deleted until it is pruned.
    missing = `git still lists ${found} for ${base}, but that folder is gone. Run "git worktree prune", check ${base} out again, then merge.`;
  } else {
    target = found;
  }
  const inMain = target !== null && (await sameFolder(target, repoRoot));
  const where = inMain ? "the main folder" : target ?? "";
  const Where = inMain ? "The main folder" : where;
  checks.push({
    label: target ? `${base} is checked out in ${where}` : `${base} is checked out`,
    ok: target !== null,
    detail: target ? null : missing,
  });

  const targetChanges = target ? await git.status(target, false) : [];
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
    detail: dirty || ahead > 0 ? null : `The task has no changes that ${base} does not already have.`,
  });

  // What the merge would bring in: the branch plus anything not yet committed in the worktree,
  // checked as a throwaway commit so nothing is committed before the checks pass.
  let rev: string | null = branchOk ? thread.branch : null;
  if (rev && dirty && thread.worktreePath) rev = await git.snapshotCommit(thread.worktreePath).catch(() => rev);

  if (rev && target) {
    const added = await git.addedFiles(repoRoot, base, rev);
    const inTheWay = added.length ? await git.untrackedAmong(target, added) : [];
    checks.push({
      label: "No untracked files in the way",
      ok: inTheWay.length === 0,
      detail: inTheWay.length
        ? `${Where} has ${inTheWay.length === 1 ? "an untracked file" : "untracked files"} the merge would overwrite: ${inTheWay
            .slice(0, 5)
            .join(", ")}${inTheWay.length > 5 ? ` and ${inTheWay.length - 5} more` : ""}. Move or delete ${inTheWay.length === 1 ? "it" : "them"}, then merge.`
        : null,
    });
  }

  const blocking = checks.find((c) => !c.ok) ?? null;

  let conflicts: string[] = [];
  if (rev) {
    const found = await git.mergeConflicts(repoRoot, base, rev);
    // Those brought into the task to be resolved are no conflict to git any more, but must not reach the base branch.
    // Without the base branch there is nothing to compare with, and a check above has failed.
    const left = (await git.branchExists(repoRoot, base)) ? await git.unresolved(repoRoot, base, rev, opts.lastTurn ?? 0) : [];
    conflicts = [...new Set([...(found ?? []), ...left])];
    checks.push({
      label: `No conflicts with ${base}`,
      ok: conflicts.length === 0,
      detail:
        found === null && !conflicts.length
          ? "This git version cannot check ahead of time; the merge stops cleanly if there are conflicts."
          : conflicts.length
            ? `${count(conflicts.length, "file")} ${conflicts.length === 1 ? "conflicts" : "conflict"}: ${conflicts.slice(0, 5).join(", ")}`
            : null,
    });
  }
  return { checks, blocking, conflicts, dirty, target };
}
