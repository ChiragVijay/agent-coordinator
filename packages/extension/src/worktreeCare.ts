import * as vscode from "vscode";
import {
  type CleanupPolicy,
  diffStats,
  type DiffStats,
  type ThreadDiff,
  type WorktreeSettings,
  type WorktreeUsage,
} from "@agent-coordinator/core";
import {
  autoCleanupIds,
  cleanupCandidates,
  exists,
  folderSize,
  threadDiff,
  type ThreadService,
} from "@agent-coordinator/core/node";
import type { Host } from "./host";

const GB = 1024 ** 3;
const HOUR = 60 * 60 * 1000;
const COUNT_DELAY_MS = 300;

/**
 * Looks after the threads' worktrees in the background: what each has changed, how much disk
 * they take, and removing the ones the user's settings or "Clean up" say can go.
 */
export class WorktreeCare implements vscode.Disposable {
  /** Changes on each thread's branch, computed in the background after turns and merges. */
  private readonly stats = new Map<string, DiffStats>();
  private sizes = new Map<string, number>();
  private sizesAt: string | null = null;
  private warned = false;
  private measureTimer: NodeJS.Timeout | undefined;
  private readonly unmeasured = new Set<string>();
  private countTimer: NodeJS.Timeout | undefined;
  private counting = false;
  private readonly stale = new Set<string>();
  private readonly cleanupTimer = setInterval(() => void this.autoCleanup(), HOUR);

  constructor(private readonly host: Host) {}

  /** Forgets the last project's measurements; another one is opening. */
  reset(): void {
    this.stats.clear();
    this.sizes = new Map();
    this.sizesAt = null;
    this.warned = false;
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

  private async recount(): Promise<void> {
    this.countTimer = undefined;
    this.counting = true;
    const ids = [...this.stale];
    this.stale.clear();
    const threads = this.host.threads();
    const repo = this.host.repository();
    if (threads && repo) {
      for (const id of ids) {
        if (!threads.has(id)) continue;
        const t = threads.get(id);
        try {
          this.noteChanges(id, t.discarded ? null : await threadDiff(repo.git, repo.root, t));
        } catch (err) {
          this.host.log.warn(`could not read changes for ${id}: ${String(err)}`);
        }
      }
      this.host.schedulePush();
    }
    this.counting = false;
    if (this.stale.size) this.refreshStats([]);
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

  settings(): WorktreeSettings {
    const c = configuration();
    const cleanup = c.get<string>("worktrees.cleanup");
    return {
      cleanup: (cleanup === "idle" || cleanup === "never" ? cleanup : "onMerge") satisfies CleanupPolicy,
      idleDays: Math.max(1, Math.floor(c.get<number>("worktrees.idleDays") ?? 7)),
      deleteMergedBranches: c.get<boolean>("worktrees.deleteMergedBranches") ?? true,
    };
  }

  async usage(threads: ThreadService): Promise<WorktreeUsage> {
    const c = configuration();
    let count = 0;
    for (const t of threads.list()) if (t.worktreePath && (await exists(t.worktreePath))) count++;
    return {
      count,
      bytes: this.sizesAt ? [...this.sizes.values()].reduce((a, b) => a + b, 0) : null,
      perThread: Object.fromEntries(this.sizes),
      maxCount: Math.max(1, Math.floor(c.get<number>("worktrees.maxCount") ?? 8)),
      maxBytes: Math.max(0.5, c.get<number>("worktrees.maxSizeGB") ?? 5) * GB,
      measuredAt: this.sizesAt,
    };
  }

  /**
   * Tells the user that one more worktree goes past their limit. It only tells: the thread starts
   * anyway, and they hear about it once, not for each thread after that.
   */
  async warnAtLimit(threads: ThreadService): Promise<void> {
    const u = await this.usage(threads);
    const full = u.count >= u.maxCount;
    const large = u.bytes !== null && u.bytes >= u.maxBytes;
    if (!full && !large) this.warned = false;
    if ((!full && !large) || this.warned) return;
    this.warned = true;
    const choice = await vscode.window.showWarningMessage(
      full
        ? `This project now has ${u.count + 1} copies of the repo; its limit is ${u.maxCount}.`
        : `This project's copies of the repo take more than their limit of ${u.maxBytes / GB} GB.`,
      "Clean up",
    );
    if (choice) await vscode.commands.executeCommand("agentCoordinator.cleanUpWorktrees");
  }

  /** With the "idle" policy, removes worktrees of idle threads (never ones with changes). */
  async autoCleanup(): Promise<void> {
    const threads = this.host.threads();
    const s = this.settings();
    if (!threads || s.cleanup !== "idle") return;
    let removed = 0;
    for (const id of autoCleanupIds(threads.list(), s.cleanup, s.idleDays, new Date())) {
      try {
        await this.remove(threads, id, "idle");
        removed++;
      } catch {
        // Kept (changes, or git refused); Clean up now lists it with the reason.
      }
    }
    if (removed) {
      this.host.log.info(`removed ${removed} idle worktree(s)`);
      this.scheduleMeasure([]);
    }
  }

  /** Sends the views what "Clean up" can remove, and what it keeps and why. */
  async postCandidates(threads: ThreadService): Promise<void> {
    const repo = this.host.repository();
    if (!repo) throw new Error("Threads need a git repository.");
    const candidates = await cleanupCandidates(repo.git, threads.list(), {
      idleDays: this.settings().idleDays,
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
  private async remove(threads: ThreadService, id: string, reason: "idle" | "cleanup"): Promise<void> {
    await this.host.runner()?.stop(id);
    const { events } = await threads.removeWorktree(id, { reason, deleteMergedBranch: this.settings().deleteMergedBranches });
    if (events.length) this.host.post({ type: "appendEvents", threadId: id, events });
  }

  dispose(): void {
    clearTimeout(this.measureTimer);
    clearTimeout(this.countTimer);
    clearInterval(this.cleanupTimer);
  }
}

function configuration(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration("agentCoordinator", vscode.workspace.workspaceFolders?.[0]?.uri);
}
