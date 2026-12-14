import { agentLabel, type DiffStats, type Thread } from "@agent-coordinator/core";
import { formatBytes, plural } from "../components/format";
import { Icon } from "../components/Icon";
import { Ring } from "../components/Ring";
import { ago } from "../components/time";
import { useStore } from "../store";

export function ThreadList() {
  const app = useStore((s) => s.app)!;
  const filter = useStore((s) => s.filter);
  const setFilter = useStore((s) => s.setFilter);
  const showArchived = useStore((s) => s.showArchived);
  const toggleArchived = useStore((s) => s.toggleArchived);
  const go = useStore((s) => s.go);

  if (!app.repo.ok) {
    return (
      <section className="empty pad">
        <h2>Threads need a git repository</h2>
        <p className="muted">{app.repo.reason}</p>
      </section>
    );
  }

  const q = filter.trim().toLowerCase();
  const match = (t: Thread) => !q || t.name.toLowerCase().includes(q) || (t.branch ?? "").includes(q);
  const visible = app.threads.filter(match);
  const open = visible.filter((t) => t.status !== "archived");
  const review = (t: Thread) => !t.merged && !!app.stats[t.id] && (t.status === "idle" || t.status === "paused");
  const needsYou = open.filter((t) => t.status === "awaiting-approval");
  const working = open.filter((t) => t.status === "running");
  const ready = open.filter(review);
  const idle = open.filter((t) => (t.status === "idle" || t.status === "paused") && !review(t));
  const archived = visible.filter((t) => t.status === "archived");

  if (app.threads.length === 0) {
    return (
      <section className="empty pad">
        <h2>No threads yet</h2>
        <p className="muted">
          A thread runs one agent in its own git worktree, on its own branch, so several can work on this repo at
          once without stepping on each other.
        </p>
        <div className="row">
          <button type="button" className="btn" onClick={() => go({ newThread: true })}>
            <Icon name="plus" />
            New thread
          </button>
        </div>
      </section>
    );
  }

  return (
    <div className="list-page">
      <div className="toolbar">
        <label className="input-wrap">
          <Icon name="search" />
          <input
            placeholder="Filter threads"
            aria-label="Filter threads"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </label>
        <button type="button" className="btn" onClick={() => go({ newThread: true })}>
          <Icon name="plus" />
          New
        </button>
      </div>
      <div className="groups">
        {needsYou.length > 0 && <Group label="NEEDS YOU" threads={needsYou} />}
        {working.length > 0 && <Group label="WORKING" threads={working} />}
        {ready.length > 0 && <Group label="READY FOR REVIEW" threads={ready} />}
        {idle.length > 0 && <Group label="IDLE" threads={idle} />}
        {open.length === 0 && q && <p className="muted pad">No threads match “{filter}”.</p>}
        {archived.length > 0 && (
          <>
            <button type="button" className="disclosure" aria-expanded={showArchived} onClick={toggleArchived}>
              <span className={showArchived ? "chev open" : "chev"}>
                <Icon name="chevron" size={12} />
              </span>
              <span className="grow">Archived</span>
              <span className="mono muted">{archived.length}</span>
            </button>
            {showArchived && archived.map((t) => <Row key={t.id} thread={t} />)}
          </>
        )}
      </div>
      <UsageFooter />
    </div>
  );
}

/** Worktree count and size; turns amber at 80% of either limit. */
function UsageFooter() {
  const u = useStore((s) => s.app?.worktreeUsage);
  const openCleanup = useStore((s) => s.openCleanup);
  if (!u) return null;
  const warn = u.count >= u.maxCount * 0.8 || (u.bytes ?? 0) >= u.maxBytes * 0.8;
  return (
    <footer className="list-foot" data-warn={warn}>
      <Icon name="folder" size={12} />
      <span className="grow">
        {u.count} of {plural(u.maxCount, "worktree")} · {formatBytes(u.bytes)} of {formatBytes(u.maxBytes)}
      </span>
      <button type="button" className="link" onClick={openCleanup}>
        Clean up…
      </button>
    </footer>
  );
}

function Group({ label, threads }: { label: string; threads: Thread[] }) {
  return (
    <>
      <div className="group-label">
        {label} · {threads.length}
      </div>
      {threads.map((t) => (
        <Row key={t.id} thread={t} />
      ))}
    </>
  );
}

function Row({ thread: t }: { thread: Thread }) {
  const openThread = useStore((s) => s.openThread);
  const stats = useStore((s) => s.app?.stats[t.id]);
  const elsewhere = useStore((s) => s.app?.elsewhere.includes(t.id) ?? false);
  return (
    <button type="button" className="thread-row" onClick={() => openThread(t.id)}>
      <span className="ring-slot">
        <Ring status={t.status} />
      </span>
      <span className="grow col">
        <span className="row-top">
          <span className="name">{t.name}</span>
          {t.status === "awaiting-approval" && !elsewhere && <span className="pill pill-wait">Approve</span>}
          <span className="mono muted small">{ago(t.updatedAt)}</span>
        </span>
        <span className="sub">
          {agentLabel(t.agent)} · {elsewhere ? "Running in another window" : subtitle(t, stats)}
        </span>
      </span>
    </button>
  );
}

function subtitle(t: Thread, stats: DiffStats | undefined): string {
  if (t.discarded) return "Discarded";
  if (t.keptReason) return "Archived, worktree kept";
  if (t.note && t.status !== "archived") return t.note;
  const changes = stats ? `${plural(stats.files, "file")} · +${stats.added} −${stats.removed}` : null;
  switch (t.status) {
    case "paused":
      return changes ? `Paused · ${changes}` : "Paused";
    case "archived":
      if (t.merged) return `Merged into ${t.merged.into}`;
      return t.branch ? `Archived · ${t.branch}` : "Archived";
    case "running":
      return "Working";
    case "awaiting-approval":
      return "Needs your approval";
    default:
      if (t.merged) return `Merged into ${t.merged.into}`;
      return changes ?? t.branch ?? "Idle";
  }
}
