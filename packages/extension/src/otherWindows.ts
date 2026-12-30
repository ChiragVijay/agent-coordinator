import * as path from "node:path";
import * as vscode from "vscode";
import { hasTurnInProgress, startsWithSetup } from "@agent-coordinator/core";
import type { ThreadService } from "@agent-coordinator/core/node";
import type { Host } from "./host";

/** How often a window looks at threads another window is running, besides watching their logs. */
const ELSEWHERE_POLL_MS = 5000;

/**
 * Keeps this window up to date with the others on the same repository, which share its project:
 * picks up what they wrote to the threads' logs, and which turns they are running.
 */
export class OtherWindows implements vscode.Disposable {
  private watcher: vscode.FileSystemWatcher | undefined;
  private timer: NodeJS.Timeout | undefined;
  private poll: NodeJS.Timeout | undefined;
  private syncing: Promise<void> | null = null;
  private syncAgain = false;
  /** Threads whose turn another window is running, as last read. */
  private elsewhere = new Set<string>();

  constructor(
    private readonly host: Host,
    /** Resolves once any project load in progress has finished. */
    private readonly loaded: () => Promise<void>,
    /** Other windows changed these threads. */
    private readonly touched: (threadIds: string[]) => void,
  ) {}

  /** Watches the project's thread logs; they change when another window works on it. */
  watch(root: string): void {
    const pattern = new vscode.RelativePattern(vscode.Uri.file(path.join(root, "threads")), "*.jsonl");
    this.watcher = vscode.workspace.createFileSystemWatcher(pattern);
    this.watcher.onDidChange((uri) => {
      // This window's own writes (a turn it is running) are already read.
      if (!this.host.threads()?.leases.holds(path.basename(uri.fsPath, ".jsonl"))) this.schedule(300);
    });
    this.watcher.onDidCreate(() => this.schedule(300));
  }

  /** The project is closing: stop watching it. */
  reset(): void {
    this.watcher?.dispose();
    this.watcher = undefined;
    this.elsewhere.clear();
  }

  schedule(delay: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.sync(), delay);
  }

  /** Reads what other windows wrote, one pass at a time. */
  private sync(): Promise<void> {
    if (this.syncing) {
      this.syncAgain = true;
      return this.syncing;
    }
    this.syncing = (async () => {
      try {
        do {
          this.syncAgain = false;
          await this.syncOnce();
        } while (this.syncAgain);
      } catch (err) {
        this.host.log.warn(`could not read other windows' changes: ${String(err)}`);
      } finally {
        this.syncing = null;
      }
    })();
    return this.syncing;
  }

  private async syncOnce(): Promise<void> {
    await this.loaded();
    const threads = this.host.threads();
    if (!threads) return;
    const touched: string[] = [];
    for (const t of threads.list()) {
      const events = await threads.sync(t.id);
      if (!events.length) continue;
      touched.push(t.id);
      this.host.post({ type: "appendEvents", threadId: t.id, events });
      this.host.runner()?.observe(t.id, events);
      // This window's agent process has an older copy of the thread; start afresh next time.
      await this.host.runner()?.forget(t.id);
    }
    for (const id of await threads.syncNew()) {
      touched.push(id);
      this.host.runner()?.observe(id, (await threads.events(id)).records);
    }
    // A window that was running a turn may have closed: its turn ends here as interrupted.
    for (const { id, events } of await threads.settleOrphans()) {
      touched.push(id);
      this.host.post({ type: "appendEvents", threadId: id, events });
      await this.host.runner()?.forget(id);
    }
    const elsewhere = new Set(await runningElsewhere(threads));
    const changed = touched.length > 0 || !sameSet(elsewhere, this.elsewhere);
    this.elsewhere = elsewhere;
    // Watching files misses some changes (network drives, some editors); look every few seconds
    // until every turn that is not this window's has ended. The leases cannot tell: a window may
    // have let go of one since its log was read above.
    clearTimeout(this.poll);
    const open = threads.list().some((t) => (hasTurnInProgress(t) || startsWithSetup(t)) && !threads.leases.holds(t.id));
    if (open) this.poll = setTimeout(() => this.schedule(0), ELSEWHERE_POLL_MS);
    // A window that closed in the middle of a setup leaves the task to the others.
    if (changed) this.touched(touched);
    if (changed) this.host.schedulePush();
  }

  dispose(): void {
    clearTimeout(this.timer);
    clearTimeout(this.poll);
    this.watcher?.dispose();
  }
}

/** The threads whose turn another open window is running now. */
export async function runningElsewhere(threads: ThreadService): Promise<string[]> {
  const ids: string[] = [];
  for (const t of threads.list()) if (await threads.runningElsewhere(t.id)) ids.push(t.id);
  return ids;
}

function sameSet(a: Set<string>, b: Set<string>): boolean {
  return a.size === b.size && [...a].every((x) => b.has(x));
}
