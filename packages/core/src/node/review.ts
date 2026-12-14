import { open } from "node:fs/promises";
import * as path from "node:path";
import { addedFileDiff, parseUnifiedDiff, type ThreadDiff } from "../diff";
import type { MergeCheck } from "../protocol";
import type { Thread } from "../schema";
import { exists } from "./fsutil";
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
}

/**
 * The checks the merge sheet shows. Nothing here changes a file: conflicts are found with
 * `git merge-tree`, which works on commits only.
 */
export async function mergePreflight(git: Git, repoRoot: string, thread: Thread): Promise<Preflight> {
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

  const current = await git.currentBranch(repoRoot).catch(() => "");
  checks.push({
    label: `${base} is checked out in the main folder`,
    ok: current === base,
    detail: current === base ? null : `The main folder is on ${current || "a detached commit"}. Switch it to ${base} first.`,
  });

  const mainChanges = await git.status(repoRoot, false).catch(() => []);
  checks.push({
    label: `${base} has no uncommitted changes`,
    ok: mainChanges.length === 0,
    detail: mainChanges.length === 0 ? null : `${count(mainChanges.length, "file")} changed in the main folder. Commit or stash them first.`,
  });

  const dirty = live && thread.worktreePath ? (await git.status(thread.worktreePath, true)).length > 0 : false;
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

  if (rev) {
    const added = await git.addedFiles(repoRoot, base, rev).catch(() => []);
    const inTheWay = added.length ? await git.untrackedAmong(repoRoot, added).catch(() => []) : [];
    checks.push({
      label: "No untracked files in the way",
      ok: inTheWay.length === 0,
      detail: inTheWay.length
        ? `The main folder has ${inTheWay.length === 1 ? "an untracked file" : "untracked files"} the merge would overwrite: ${inTheWay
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
  return { checks, blocking, conflicts, dirty };
}

export function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** The commit message the merge sheet starts with: the thread's name. (M3 drafts a fuller one.) */
export function defaultMergeMessage(thread: Thread): string {
  return thread.name;
}
