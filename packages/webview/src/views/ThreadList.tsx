import type { Thread } from "@agent-coordinator/core";
import { formatBytes } from "../components/format";
import { Icon } from "../components/Icon";
import { NoRepo } from "../components/notices";
import { ThreadRow } from "../components/ThreadRow";
import { readyToReview } from "../components/threads";
import { FILTER_BOX, useStore } from "../store";

/** Below this many threads, a filter box is in the way more than it helps. */
const FILTER_FROM = 8;

export function ThreadList() {
  const app = useStore((s) => s.app)!;
  const go = useStore((s) => s.go);
  const filter = useStore((s) => s.drafts[FILTER_BOX] ?? "");
  const setDraft = useStore((s) => s.setDraft);
  const showArchived = useStore((s) => s.showArchived);
  const toggleArchived = useStore((s) => s.toggleArchived);

  if (!app.repo.ok) return <NoRepo app={app} />;

  const newThread = (
    <button type="button" className="btn" onClick={() => go({ at: "new-thread" })}>
      <Icon name="plus" />
      New thread
    </button>
  );
  if (app.threads.length === 0) {
    return (
      <section className="empty">
        <h1>No threads yet</h1>
        <p className="muted">
          A thread is one task for Codex. Each works in its own copy of the repo (a git worktree), so several can run at once
          without getting in each other's way.
        </p>
        <div className="row">{newThread}</div>
      </section>
    );
  }

  const canFilter = app.threads.length >= FILTER_FROM;
  const q = canFilter ? filter.trim().toLowerCase() : "";
  const visible = app.threads.filter((t) => t.name.toLowerCase().includes(q) || (t.branch ?? "").includes(q));
  const open = visible.filter((t) => t.status !== "archived");
  const archived = visible.filter((t) => t.status === "archived");
  const review = open.filter((t) => readyToReview(t, app.stats[t.id]));
  const groups: [string, Thread[]][] = [
    ["Needs your approval", open.filter((t) => t.status === "awaiting-approval")],
    ["Ready to review", review],
    ["Working", open.filter((t) => t.status === "running")],
    ["Idle", open.filter((t) => t.status === "idle" && !review.includes(t))],
  ];

  return (
    <div className="screen">
      <div className="toolbar">
        {newThread}
        {canFilter && (
          <label className="input-wrap">
            <Icon name="search" />
            <input placeholder="Filter" aria-label="Filter threads" value={filter} onChange={(e) => setDraft(FILTER_BOX, e.target.value)} />
          </label>
        )}
      </div>
      <div className="scroll groups">
        {groups.map(
          ([label, threads]) =>
            threads.length > 0 && (
              <section key={label} aria-label={label}>
                <h2 className="label">{label}</h2>
                {threads.map((t) => (
                  <ThreadRow key={t.id} thread={t} to={{ at: "thread", id: t.id }} />
                ))}
              </section>
            ),
        )}
        {visible.length === 0 && <p className="muted pad">No threads match “{filter}”.</p>}
        {archived.length > 0 && (
          <section aria-label="Archived">
            <button type="button" className="disclosure" aria-expanded={showArchived || !!q} onClick={toggleArchived}>
              <Icon name="chevron" size={12} />
              Archived ({archived.length})
            </button>
            {(showArchived || q) && archived.map((t) => <ThreadRow key={t.id} thread={t} to={{ at: "thread", id: t.id }} />)}
          </section>
        )}
      </div>
      <DiskUse />
    </div>
  );
}

/** How much room the worktrees take; it stands out once a limit is near, when new threads will soon have to wait. */
function DiskUse() {
  const u = useStore((s) => s.app?.worktreeUsage);
  const go = useStore((s) => s.go);
  if (!u?.count) return null;
  const near = u.count >= u.maxCount * 0.8 || (u.bytes ?? 0) >= u.maxBytes * 0.8;
  return (
    <footer className="disk-use" data-warn={near}>
      <span className="grow">
        {near ? `${u.count} of ${u.maxCount}` : u.count} {u.count === 1 && !near ? "worktree" : "worktrees"}
        {u.bytes !== null && ` · ${formatBytes(u.bytes)}`}
        {near && ` of ${formatBytes(u.maxBytes)}`}
      </span>
      <button type="button" className="link" onClick={() => go({ at: "cleanup" })}>
        Clean up…
      </button>
    </footer>
  );
}
