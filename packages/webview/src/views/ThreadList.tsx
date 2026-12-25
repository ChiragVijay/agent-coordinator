import type { Thread } from "@agent-coordinator/core";
import { formatBytes } from "../components/format";
import { Icon } from "../components/Icon";
import { CommitFirst, noCommit, NoRepo } from "../components/notices";
import { ThreadRow } from "../components/ThreadRow";
import { markOf, needsYou, useNow } from "../components/threads";
import { useKeptScroll } from "../components/useKeptScroll";
import { over } from "../screen";
import { FILTER_BOX, useStore } from "../store";

/** Below this many tasks, a filter box is in the way more than it helps. */
const FILTER_FROM = 8;

export function ThreadList() {
  const now = useNow();
  const { app } = now;
  const go = useStore((s) => s.go);
  const filter = useStore((s) => s.drafts[FILTER_BOX] ?? "");
  const setDraft = useStore((s) => s.setDraft);
  const showArchived = useStore((s) => s.showArchived);
  const toggleArchived = useStore((s) => s.toggleArchived);
  const list = useKeptScroll("threads");

  if (!app.repo.ok) return <NoRepo app={app} />;

  // Once there are tasks, the "+" above the sidebar is enough.
  if (app.threads.length === 0) {
    return (
      <section className="pad stack">
        <h1 className="title">No tasks yet</h1>
        <p className="muted">Ask the coordinator on Home for what you want done and it starts the tasks, or start one yourself.</p>
        {noCommit(app) ? (
          <CommitFirst />
        ) : (
          <div className="row">
            <button type="button" className="btn" onClick={() => go(over("new-thread", { at: "threads" }))}>
              New task
            </button>
          </div>
        )}
      </section>
    );
  }

  const canFilter = app.threads.length >= FILTER_FROM;
  const q = canFilter ? filter.trim().toLowerCase() : "";
  const visible = app.threads.filter((t) => t.name.toLowerCase().includes(q) || (t.branch ?? "").includes(q));
  const needing = needsYou(now).flatMap(({ thread }) => (visible.includes(thread) ? [thread] : []));
  const rest = visible.filter((t) => !needing.includes(t));
  const marked = (mark: string) => rest.filter((t) => markOf(now, t) === mark);
  const working = marked("running");
  const archived = marked("archived");
  const { tasksAtOnce } = app.settings;
  const groups: [string, Thread[], string?][] = [
    ["Needs you", needing],
    // Tasks the user starts do not wait, so there can be more than the limit.
    ["Working", working, !q && working.length <= tasksAtOnce ? ` · ${working.length} of ${tasksAtOnce}` : ""],
    // The oldest starts first.
    ["Queued", marked("queued").toReversed()],
    ["Done", marked("done")],
  ];

  return (
    <div className="screen">
      {canFilter && (
        <div className="pad toolbar">
          <input
            className="input"
            placeholder="Filter"
            aria-label="Filter tasks"
            value={filter}
            onChange={(e) => setDraft(FILTER_BOX, e.target.value)}
          />
        </div>
      )}
      <div className="scroll groups" {...list}>
        {groups.map(
          ([label, threads, more]) =>
            threads.length > 0 && (
              <section key={label} aria-label={label}>
                <h2 className="label">
                  {label}
                  {more}
                </h2>
                {threads.map((t) => (
                  <ThreadRow key={t.id} thread={t} to={{ at: "thread", id: t.id }} />
                ))}
              </section>
            ),
        )}
        {visible.length === 0 && <p className="muted pad">No tasks match “{filter}”.</p>}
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

/** How much room the tasks' copies of the repo take. */
function DiskUse() {
  const u = useStore((s) => s.app?.worktreeUsage);
  const go = useStore((s) => s.go);
  if (!u?.count) return null;
  return (
    <footer className="disk-use bar small">
      <span className="grow muted">
        {u.count} {u.count === 1 ? "copy" : "copies"} on disk{!!u.bytes && `, ${formatBytes(u.bytes)}`}
      </span>
      <button type="button" className="btn btn-quiet" onClick={() => go(over("cleanup", { at: "threads" }))}>
        Clean up…
      </button>
    </footer>
  );
}
