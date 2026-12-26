import { lstat, readdir } from "node:fs/promises";
import * as path from "node:path";
import type { DiffStats } from "../diff";
import type { CleanupCandidate } from "../protocol";
import type { Thread } from "../schema";
import type { Git } from "./git";
import { count } from "../ids";
import { hasTurnInProgress } from "../reduce";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** From here on a thread counts as left behind, and "Clean up" offers its copy. */
const IDLE_DAYS = 7;

/**
 * Worktrees that "Clean up now" offers to remove: merged threads, archived ones whose
 * worktree was kept, and threads idle for a week. Running threads are never listed.
 * A worktree with uncommitted changes is listed as kept, with how many files.
 */
export async function cleanupCandidates(
  git: Git,
  threads: readonly Thread[],
  opts: { now: Date; sizes: Readonly<Record<string, number>>; exists(p: string): Promise<boolean> },
): Promise<CleanupCandidate[]> {
  const out: CleanupCandidate[] = [];
  for (const t of threads) {
    if (!t.worktreePath || hasTurnInProgress(t)) continue;
    if (!(await opts.exists(t.worktreePath))) continue;
    const reason = whyRemovable(t, opts.now);
    if (!reason) continue;
    let keptBecause: string | null = null;
    try {
      const changes = await git.status(t.worktreePath, true);
      const work = changes.length ? null : await git.ignoredWork(t.worktreePath);
      if (changes.length) keptBecause = count(changes.length, "uncommitted file");
      else if (work) keptBecause = `it has ignored files that may be yours: ${work}`;
    } catch {
      keptBecause = "git could not read this worktree";
    }
    out.push({
      threadId: t.id,
      name: t.name,
      bytes: opts.sizes[t.id] ?? null,
      reason,
      keptBecause,
    });
  }
  return out;
}

/** Why a thread's worktree can go, or null when it should stay. */
export function whyRemovable(t: Thread, now: Date): string | null {
  if (t.merged) return `Merged ${ago(t.merged.at, now)}`;
  if (t.status === "archived") return "Archived, branch kept";
  const idle = (now.getTime() - Date.parse(t.updatedAt)) / DAY;
  if (idle >= IDLE_DAYS) return `Idle ${Math.floor(idle)} days`;
  return null;
}

/**
 * Copies nobody chose that turned out not to be needed: the agent finished without changing
 * anything, an hour ago or more. They go on their own, and come back if the thread goes on.
 */
export function unneededCopies(threads: readonly Thread[], changes: (id: string) => DiffStats | null, now: Date): string[] {
  return threads
    .filter((t) => t.place === "auto" && t.worktreePath && t.status === "idle" && !t.queued && !t.note && t.said !== null)
    .filter((t) => !changes(t.id) && now.getTime() - Date.parse(t.updatedAt) >= HOUR)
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
