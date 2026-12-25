import type { Thread } from "@agent-coordinator/core";
import { formatBytes } from "../components/format";
import { Icon } from "../components/Icon";
import { CommitFirst, noCommit, NoRepo } from "../components/notices";
import { ThreadRow } from "../components/ThreadRow";
import { markOf, needsYou, useNow } from "../components/threads";
import { FILTER_BOX, useStore } from "../store";

/** Below this many threads, a filter box is in the way more than it helps. */
const FILTER_FROM = 8;

export function ThreadList() {
  const now = useNow();
  const { app } = now;
  const go = useStore((s) => s.go);
  const filter = useStore((s) => s.drafts[FILTER_BOX] ?? "");
  const setDraft = useStore((s) => s.setDraft);
  const showArchived = useStore((s) => s.showArchived);
  const toggleArchived = useStore((s) => s.toggleArchived);

  if (!app.repo.ok) return <NoRepo app={app} />;

  // Once there are threads, the "+" above the sidebar is enough.
  if (app.threads.length === 0) {
    return (
      <section className="pad stack">
        <h1 className="title">No threads yet</h1>
        <p className="muted">
          A thread is one task for Codex, done in its own copy of the repo (a git worktree). Several can run at once without
          getting in each other's way.
        </p>
        {noCommit(app) ? (
          <CommitFirst />
        ) : (
          <div className="row">
            <button type="button" className="btn" onClick={() => go({ at: "new-thread" })}>
              New thread
            </button>
          </div>
        )}
      </section>
    );
  }

  const canFilter = app.threads.length >= FILTER_FROM;
  const q = canFilter ? filter.trim().toLowerCase() : "";
  const visible = app.threads.filter((t) => t.name.toLowerCase().includes(q) || (t.branch ?? "").includes(q));
  const waiting = needsYou(now).flatMap(({ thread }) => (visible.includes(thread) ? [thread] : []));
  const rest = visible.filter((t) => !waiting.includes(t));
  const marked = (mark: string) => rest.filter((t) => markOf(now, t) === mark);
  const archived = marked("archived");
  const groups: [string, Thread[]][] = [
    ["Needs you", waiting],
    ["Working", marked("running")],
    ["Idle", marked("idle")],
  ];

  return (
    <div className="screen">
      {canFilter && (
        <div className="pad toolbar">
          <input
            className="input"
            placeholder="Filter"
            aria-label="Filter threads"
            value={filter}
            onChange={(e) => setDraft(FILTER_BOX, e.target.value)}
          />
        </div>
      )}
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
            <button type="button" className="line-btn" aria-expanded={showArchived || !!q} onClick={toggleArchived}>
              <Icon name="chevron" />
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

/** How much room the threads' copies of the repo take. It stands out once a limit is near, when new threads will soon have to wait. */
function DiskUse() {
  const u = useStore((s) => s.app?.worktreeUsage);
  const go = useStore((s) => s.go);
  if (!u?.count) return null;
  const near = u.count >= u.maxCount * 0.8 || (u.bytes ?? 0) >= u.maxBytes * 0.8;
  return (
    <footer className="disk-use bar small">
      <span className={near ? "grow warn" : "grow muted"}>
        {near ? `${u.count} of ${u.maxCount} copies` : `${u.count} ${u.count === 1 ? "copy" : "copies"} on disk`}
        {u.bytes !== null && `, ${formatBytes(u.bytes)}`}
        {near && ` of ${formatBytes(u.maxBytes)}`}
      </span>
      <button type="button" className="btn btn-quiet" onClick={() => go({ at: "cleanup" })}>
        Clean up…
      </button>
    </footer>
  );
}
