import * as vscode from "vscode";
import {
  diffStats,
  type DiffStats,
  type ThreadDiff,
  type WorktreeUsage,
} from "@agent-coordinator/core";
import {
  cleanupCandidates,
  exists,
  folderSize,
  threadDiff,
  type ThreadService,
  unneededCopies,
} from "@agent-coordinator/core/node";
import type { Host } from "./host";

const HOUR = 60 * 60 * 1000;
const COUNT_DELAY_MS = 300;

/**
 * Looks after the threads' worktrees in the background: what each has changed, how much disk
 * they take, and removing the ones nobody needs or that the user picks in "Clean up".
 */
export class WorktreeCare implements vscode.Disposable {
  /** Changes on each thread's branch, computed in the background after turns and merges. */
  private readonly stats = new Map<string, DiffStats>();
  private sizes = new Map<string, number>();
  private sizesAt: string | null = null;
  private measureTimer: NodeJS.Timeout | undefined;
  private readonly unmeasured = new Set<string>();
  private countTimer: NodeJS.Timeout | undefined;
  private counting = false;
  private readonly stale = new Set<string>();
  private readonly cleanupTimer = setInterval(() => void this.dropUnneeded(), HOUR);

  constructor(private readonly host: Host) {}

  /** Forgets the last project's measurements; another one is opening. */
  reset(): void {
    this.stats.clear();
    this.sizes = new Map();
    this.sizesAt = null;
  }

  /** The change counts shown in the thread list and the diff bar. */
  changes(threads: ThreadService): Record<string, DiffStats> {
    return Object.fromEntries([...this.stats].filter(([id]) => threads.has(id)));
  }

  changesOf(threadId: string): DiffStats | null {
    return this.stats.get(threadId) ?? null;
  }

  /** Keeps the counts from a diff that was just read. */
  noteChanges(threadId: string, diff: ThreadDiff | null): void {
    if (diff?.files.length) this.stats.set(threadId, diffStats(diff.files));
    else this.stats.delete(threadId);
  }

  /** Recounts in a moment. An agent can edit many files in a row, and each count runs git several times. */
  refreshStats(ids: string[], delay = COUNT_DELAY_MS): void {
    for (const id of ids) this.stale.add(id);
    // A count under way looks for more when it is done, and only a sooner one replaces one that waits.
    if (this.counting || (this.countTimer && delay)) return;
    clearTimeout(this.countTimer);
    this.countTimer = setTimeout(() => void this.recount(), delay);
  }

  /** Counts one thread's changes right away, for whoever has to know them now. */
  async countNow(id: string): Promise<void> {
    this.stale.delete(id);
    await this.count(id);
  }

  private async recount(): Promise<void> {
    this.countTimer = undefined;
    this.counting = true;
    const ids = [...this.stale];
    this.stale.clear();
    for (const id of ids) await this.count(id);
    this.host.schedulePush();
    this.counting = false;
    if (this.stale.size) this.refreshStats([]);
  }

  private async count(id: string): Promise<void> {
    const threads = this.host.threads();
    const repo = this.host.repository();
    if (!threads?.has(id) || !repo) return;
    const t = threads.get(id);
    try {
      this.noteChanges(id, t.discarded ? null : await threadDiff(repo.git, repo.root, t));
    } catch (err) {
      this.host.log.warn(`could not read changes for ${id}: ${String(err)}`);
    }
  }

  /** Measures these threads' worktrees after a while; the others' sizes are kept. */
  scheduleMeasure(ids: string[], delay = 0): void {
    for (const id of ids) this.unmeasured.add(id);
    clearTimeout(this.measureTimer);
    this.measureTimer = setTimeout(() => void this.measure(), delay);
  }

  /** Reads the size of the worktrees that may have changed. It looks at every file, so only those. */
  private async measure(): Promise<void> {
    const threads = this.host.threads();
    if (!threads) return;
    const next = new Map<string, number>();
    for (const t of threads.list()) {
      if (!t.worktreePath || !(await exists(t.worktreePath))) continue;
      const known = this.unmeasured.has(t.id) ? undefined : this.sizes.get(t.id);
      next.set(t.id, known ?? (await folderSize(t.worktreePath).catch(() => 0)));
      this.unmeasured.delete(t.id);
    }
    this.sizes = next;
    this.sizesAt = new Date().toISOString();
    this.host.schedulePush();
  }

  async usage(threads: ThreadService): Promise<WorktreeUsage> {
    let count = 0;
    for (const t of threads.list()) if (t.worktreePath && (await exists(t.worktreePath))) count++;
    return {
      count,
      bytes: this.sizesAt ? [...this.sizes.values()].reduce((a, b) => a + b, 0) : null,
      perThread: Object.fromEntries(this.sizes),
      measuredAt: this.sizesAt,
    };
  }

  /** Removes the copies of threads that turned out to change nothing. They come back if the thread goes on. */
  async dropUnneeded(): Promise<void> {
    const threads = this.host.threads();
    if (!threads) return;
    for (const { id } of threads.list()) {
      if (!unneededCopies([threads.get(id)], () => null, new Date()).length) continue;
      await this.countNow(id);
      if (this.changesOf(id)) continue;
      try {
        this.host.runner()?.assertIdle(id, "removing its copy");
        await this.remove(threads, id, "unchanged");
        this.host.log.info(`removed the unchanged worktree of ${id}`);
      } catch {
        // Kept: it has changes after all, or git refused. "Clean up" lists it with the reason.
      }
    }
    this.scheduleMeasure([]);
  }

  /** Sends the views what "Clean up" can remove, and what it keeps and why. */
  async postCandidates(threads: ThreadService): Promise<void> {
    const repo = this.host.repository();
    if (!repo) throw new Error("Tasks need a git repository.");
    const candidates = await cleanupCandidates(repo.git, threads.list(), {
      now: new Date(),
      sizes: Object.fromEntries(this.sizes),
      exists,
    });
    this.host.post({ type: "cleanup", candidates });
  }

  /** Removes the worktrees the user picked. Returns what went wrong, one line each. */
  async cleanUp(threads: ThreadService, ids: string[]): Promise<string[]> {
    const problems: string[] = [];
    for (const id of ids) {
      try {
        this.host.runner()?.assertIdle(id, "removing its copy");
        await this.remove(threads, id, "cleanup");
      } catch (err) {
        problems.push(err instanceof Error ? err.message : String(err));
      }
    }
    await this.measure();
    return problems;
  }

  /** The agent's process runs inside the worktree, so it goes first. */
  private async remove(threads: ThreadService, id: string, reason: "unchanged" | "cleanup"): Promise<void> {
    await this.host.runner()?.stop(id);
    const { events } = await threads.removeWorktree(id, reason);
    if (events.length) this.host.post({ type: "appendEvents", threadId: id, events });
  }

  dispose(): void {
    clearTimeout(this.measureTimer);
    clearTimeout(this.countTimer);
    clearInterval(this.cleanupTimer);
  }
}
