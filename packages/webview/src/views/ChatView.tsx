import { agentLabel } from "@agent-coordinator/core";
import { Icon } from "../components/Icon";
import { LABELS, Ring } from "../components/Ring";
import { ago } from "../components/time";
import { useStore } from "../store";

/**
 * The coordinator chat arrives in a later release. Until then this tab is the "since you left"
 * overview, built without a model: which threads exist and where they stand.
 */
export function ChatView() {
  const app = useStore((s) => s.app)!;
  const go = useStore((s) => s.go);
  const openThread = useStore((s) => s.openThread);
  const live = app.threads.filter((t) => t.status !== "archived");

  return (
    <div className="stack pad">
      {live.length > 0 && (
        <section className="card">
          <div className="card-title">
            <Icon name="sparkle" />
            Where things stand
          </div>
          <ul className="digest">
            {live.map((t) => (
              <li key={t.id}>
                <Ring status={t.status} size={14} />
                <span className="grow">
                  <strong>{t.name}</strong> <span className="muted">{agentLabel(t.agent)} · {LABELS[t.status].toLowerCase()}</span>
                </span>
                <span className="mono muted">{ago(t.updatedAt)}</span>
                <button type="button" className="link" onClick={() => openThread(t.id)}>
                  Open
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section className="empty">
        <h2>The coordinator is on its way</h2>
        <p className="muted">
          Soon you will ask here and it will summarize threads, keep memory current and suggest where new work
          should go. Nothing will run until you click.
        </p>
        <div className="row">
          <button type="button" className="btn" onClick={() => go({ tab: "threads", newThread: true })}>
            <Icon name="plus" />
            New thread
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => go({ tab: "memory" })}>
            <Icon name="book" />
            Project memory
          </button>
        </div>
      </section>
      <div className="composer composer-disabled" aria-disabled="true">
        <span className="muted">Ask, or @ a thread…</span>
        <button type="button" className="icon-btn" disabled aria-label="Send">
          <Icon name="chevron" />
        </button>
      </div>
    </div>
  );
}
