import { useEffect, useRef, useState } from "react";
import { agentLabel, type Thread, type ThreadEvent } from "@agent-coordinator/core";
import { Icon } from "../components/Icon";
import { LABELS, Ring } from "../components/Ring";
import { ago } from "../components/time";
import { send } from "../host";
import { useStore } from "../store";

export function ThreadView({ id }: { id: string }) {
  const thread = useStore((s) => s.app?.threads.find((t) => t.id === id));
  const log = useStore((s) => s.events[id]);
  const busy = useStore((s) => s.busy);
  const go = useStore((s) => s.go);
  const [renaming, setRenaming] = useState(false);

  if (!thread) return null;
  const t = thread;
  const archived = t.status === "archived";

  return (
    <div className="thread">
      <header className="thread-head">
        <button type="button" className="icon-btn" aria-label="Back to threads" onClick={() => go({ threadId: null })}>
          <Icon name="back" />
        </button>
        <Ring status={t.status} />
        {renaming ? (
          <RenameField thread={t} onDone={() => setRenaming(false)} />
        ) : (
          <h1 className="thread-name" title="Double-click to rename" onDoubleClick={() => setRenaming(true)}>
            {t.name}
          </h1>
        )}
        {!renaming && (
          <button type="button" className="icon-btn" aria-label="Rename thread" onClick={() => setRenaming(true)}>
            <Icon name="edit" />
          </button>
        )}
      </header>
      <div className="chips">
        <span className="chip">{agentLabel(t.agent)}</span>
        {t.branch && (
          <span className="chip mono">
            <Icon name="branch" size={12} />
            {t.branch}
          </span>
        )}
        <span className="chip">{LABELS[t.status]}</span>
      </div>

      {t.keptReason && (
        <div className="notice">
          <Icon name="info" />
          <span>{t.keptReason}</span>
        </div>
      )}

      <section className="timeline" aria-label="Thread history">
        {!log ? (
          <p className="muted">Loading history…</p>
        ) : (
          <>
            {log.events.map((e, i) => (
              <EventRow key={i} event={e} />
            ))}
            {log.skipped > 0 && (
              <p className="muted small">
                {log.skipped} damaged {log.skipped === 1 ? "line was" : "lines were"} skipped in this thread's log.
              </p>
            )}
            {!archived && (
              <div className="empty-inline">
                <p className="muted">
                  Agents start running in threads in the next update. This thread already has its own worktree and
                  branch; open it to look around or work there yourself.
                </p>
              </div>
            )}
          </>
        )}
      </section>

      <footer className="thread-foot">
        <div className="actions">
          {t.worktreePath && (
            <>
              <button
                type="button"
                className="btn btn-secondary"
                title={t.worktreePath}
                onClick={() => send({ type: "openWorktree", id: t.id, newWindow: true })}
              >
                <Icon name="window" />
                Open worktree
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => send({ type: "openWorktree", id: t.id, newWindow: false })}
              >
                <Icon name="terminal" />
                Terminal
              </button>
            </>
          )}
        </div>
        <div className="actions">
          {t.status === "idle" && (
            <button type="button" className="btn btn-ghost" disabled={!!busy} onClick={() => send({ type: "pauseThread", id: t.id })}>
              <Icon name="pause" />
              Pause
            </button>
          )}
          {t.status === "paused" && (
            <button type="button" className="btn btn-ghost" disabled={!!busy} onClick={() => send({ type: "resumeThread", id: t.id })}>
              <Icon name="play" />
              Resume
            </button>
          )}
          {!archived && (
            <button type="button" className="btn btn-ghost" disabled={!!busy} onClick={() => send({ type: "archiveThread", id: t.id })}>
              <Icon name="archive" />
              Archive
            </button>
          )}
          {archived && !t.discarded && (
            <button type="button" className="btn btn-secondary" disabled={!!busy} onClick={() => send({ type: "restoreThread", id: t.id })}>
              <Icon name="refresh" />
              Restore
            </button>
          )}
          {!t.discarded && (
            <button type="button" className="btn btn-danger" disabled={!!busy} onClick={() => send({ type: "discardThread", id: t.id })}>
              <Icon name="trash" />
              Discard
            </button>
          )}
        </div>
        <p className="hint">
          <Icon name="shield" size={12} />
          Commands ask first. Edits stay in this worktree. Nothing merges without your click.
        </p>
      </footer>
    </div>
  );
}

function RenameField({ thread, onDone }: { thread: Thread; onDone: () => void }) {
  const [value, setValue] = useState(thread.name);
  const ref = useRef<HTMLInputElement>(null);
  // Enter, Escape and blur can each end the edit, and removing the field can fire a blur of
  // its own. Only the first one counts, so Escape never turns into a rename.
  const finished = useRef(false);
  useEffect(() => ref.current?.select(), []);
  const finish = (save: boolean) => {
    if (finished.current) return;
    finished.current = true;
    const name = value.trim();
    if (save && name && name !== thread.name) send({ type: "renameThread", id: thread.id, name });
    onDone();
  };
  return (
    <input
      ref={ref}
      className="rename"
      aria-label="Thread name"
      value={value}
      maxLength={80}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        if (e.key === "Enter") finish(true);
        if (e.key === "Escape") finish(false);
      }}
    />
  );
}

function EventRow({ event: e }: { event: ThreadEvent }) {
  const text = describe(e);
  if (!text) return null;
  return (
    <div className="event">
      <span className="event-dot" />
      <span className="grow">{text}</span>
      <time className="mono muted small" dateTime={e.ts} title={new Date(e.ts).toLocaleString()}>
        {ago(e.ts)}
      </time>
    </div>
  );
}

function describe(e: ThreadEvent): string | null {
  switch (e.type) {
    case "thread-created":
      return `Created on ${e.payload.branch ?? "a new branch"} from ${e.payload.baseBranch}, in its own worktree.`;
    case "thread-renamed":
      return `Renamed to “${e.payload.name}”.`;
    case "status-changed":
      return { idle: "Back to idle.", paused: "Paused.", archived: "Archived.", running: "Started a turn.", "awaiting-approval": "Waiting for approval." }[
        e.payload.status
      ];
    case "worktree-removed":
      return e.payload.discarded
        ? `Discarded: worktree removed${e.payload.branchDeleted ? " and branch deleted" : ""}.`
        : "Worktree removed; the branch is kept.";
    case "worktree-kept":
      return e.payload.reason;
    case "worktree-restored":
      return "Worktree recreated from the branch.";
    case "user-message":
    case "agent-message": {
      const text = e.payload["text"];
      return typeof text === "string" ? text : null;
    }
    default:
      return null;
  }
}
