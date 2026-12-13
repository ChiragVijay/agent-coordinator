import { lstat, readdir } from "node:fs/promises";
import * as path from "node:path";
import type { CleanupCandidate, CleanupPolicy } from "../protocol";
import type { Thread } from "../schema";
import type { Git } from "./git";
import { count } from "./review";

const DAY = 24 * 60 * 60 * 1000;

/**
 * Worktrees that "Clean up now" offers to remove: merged threads, archived ones whose
 * worktree was kept, and threads idle for `idleDays`. Running threads are never listed.
 * A worktree with uncommitted changes is listed as kept, with how many files.
 */
export async function cleanupCandidates(
  git: Git,
  threads: readonly Thread[],
  opts: { idleDays: number; now: Date; sizes: Readonly<Record<string, number>>; exists(p: string): Promise<boolean> },
): Promise<CleanupCandidate[]> {
  const out: CleanupCandidate[] = [];
  for (const t of threads) {
    if (!t.worktreePath || t.status === "running" || t.status === "awaiting-approval") continue;
    if (!(await opts.exists(t.worktreePath))) continue;
    const reason = whyRemovable(t, opts.idleDays, opts.now);
    if (!reason) continue;
    const changes = await git.status(t.worktreePath, true).catch(() => null);
    out.push({
      threadId: t.id,
      name: t.name,
      bytes: opts.sizes[t.id] ?? null,
      reason,
      keptBecause:
        changes === null
          ? "git could not read this worktree"
          : changes.length
            ? `${count(changes.length, "uncommitted file")}`
            : null,
    });
  }
  return out;
}

/** Why a thread's worktree can go, or null when it should stay. */
export function whyRemovable(t: Thread, idleDays: number, now: Date): string | null {
  if (t.merged) return `Merged ${ago(t.merged.at, now)}`;
  if (t.status === "archived") return "Archived, branch kept";
  const idle = (now.getTime() - Date.parse(t.updatedAt)) / DAY;
  if (idle >= idleDays) return `Idle ${Math.floor(idle)} days`;
  return null;
}

/** Threads whose worktree the cleanup setting removes on its own (it skips any with changes). */
export function autoCleanupIds(threads: readonly Thread[], policy: CleanupPolicy, idleDays: number, now: Date): string[] {
  if (policy !== "idle") return [];
  return threads
    .filter((t) => t.worktreePath && t.status !== "running" && t.status !== "awaiting-approval")
    .filter((t) => whyRemovable(t, idleDays, now) !== null && !t.keptReason)
    .map((t) => t.id);
}

function ago(iso: string, now: Date): string {
  const days = Math.floor((now.getTime() - Date.parse(iso)) / DAY);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  return `${days} days ago`;
}

/**
 * Bytes used by a folder, counted without following symlinks (a worktree's node_modules may
 * link elsewhere). Yields to the event loop as it goes so a big tree never blocks the host.
 */
export async function folderSize(root: string, signal?: AbortSignal): Promise<number> {
  let total = 0;
  const stack = [root];
  let seen = 0;
  while (stack.length) {
    if (signal?.aborted) throw new Error("Measuring was cancelled.");
    const dir = stack.pop() as string;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        stack.push(p);
        continue;
      }
      if (e.isSymbolicLink()) continue;
      const s = await lstat(p).catch(() => null);
      if (s) total += s.size;
      if (++seen % 500 === 0) await new Promise((r) => setImmediate(r));
    }
  }
  return total;
}
