import { useEffect, useState } from "react";
import { type DiffFile, diffStats, type MergeStrategy, type Thread } from "@agent-coordinator/core";
import { plural } from "../components/format";
import { Icon } from "../components/Icon";
import { send } from "../host";
import { useStore } from "../store";

/** A thread's changes against its base branch, file by file, with the merge sheet. */
export function ReviewView({ id }: { id: string }) {
  const thread = useStore((s) => s.app?.threads.find((t) => t.id === id));
  const entry = useStore((s) => s.diffs[id]);
  const clearPreflight = useStore((s) => s.clearPreflight);
  // The sidebar can reopen straight onto this page (VS Code rebuilds hidden views).
  useEffect(() => {
    if (!useStore.getState().diffs[id]) send({ type: "loadDiff", id });
  }, [id]);
  const result = useStore((s) => s.mergeResults[id]);
  const go = useStore((s) => s.go);
  const [merging, setMerging] = useState(false);

  if (!thread) return null;
  const files = entry?.diff?.files ?? [];
  const stats = diffStats(files);
  const canMerge = !thread.merged && thread.status !== "archived" && files.length > 0;

  return (
    <div className="thread">
      <header className="thread-head">
        <button type="button" className="icon-btn" aria-label="Back to the thread" onClick={() => go({ review: false })}>
          <Icon name="back" />
        </button>
        <h1 className="thread-name">Review: {thread.name}</h1>
        <button type="button" className="icon-btn" aria-label="Reload changes" onClick={() => send({ type: "loadDiff", id })}>
          <Icon name="refresh" />
        </button>
      </header>
      <section className="timeline">
        {result && <MergeOutcome thread={thread} />}
        {!entry ? (
          <p className="muted">Reading changes…</p>
        ) : entry.error ? (
          <p className="notice">{entry.error}</p>
        ) : files.length === 0 ? (
          <p className="muted">No changes against {thread.baseBranch} yet.</p>
        ) : (
          <>
            <p className="review-summary">
              <strong>What changed:</strong> {plural(stats.files, "file")}{" "}
              <span className="mono">
                <span className="add">+{stats.added}</span> <span className="del">−{stats.removed}</span>
              </span>{" "}
              <span className="muted">against {thread.baseBranch}</span>
            </p>
            {files.map((f) => (
              <FileDiff key={f.path} thread={thread} file={f} />
            ))}
          </>
        )}
      </section>
      <footer className="thread-foot">
        <div className="actions">
          {canMerge && (
            <button
              type="button"
              className="btn"
              onClick={() => {
                clearPreflight(id);
                send({ type: "mergePreflight", id });
                setMerging(true);
              }}
            >
              <Icon name="branch" />
              Merge…
            </button>
          )}
          <button type="button" className="btn btn-secondary" onClick={() => go({ review: false })}>
            <Icon name="chat" />
            Ask for changes
          </button>
        </div>
      </footer>
      {merging && <MergeSheet thread={thread} onClose={() => setMerging(false)} />}
    </div>
  );
}

function FileDiff({ thread, file: f }: { thread: Thread; file: DiffFile }) {
  const [open, setOpen] = useState(true);
  return (
    <section className="file-diff">
      <div className="file-head">
        <button type="button" className="steps-head grow" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className={open ? "chev open" : "chev"}>
            <Icon name="chevron" size={12} />
          </span>
          <code className="grow">
            {f.oldPath ? `${f.oldPath} → ` : ""}
            {f.path}
          </code>
          {f.kind !== "update" && <span className="pill">{f.kind === "add" ? "new" : f.kind === "delete" ? "deleted" : "renamed"}</span>}
          <span className="mono small">
            <span className="add">+{f.added}</span> <span className="del">−{f.removed}</span>
          </span>
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label={`Open ${f.path} in the diff editor`}
          title="Open in editor"
          onClick={() => send({ type: "openDiffFile", id: thread.id, path: f.path })}
        >
          <Icon name="window" size={12} />
        </button>
      </div>
      {open &&
        (f.binary ? (
          <p className="muted small">Binary file; open it in the editor to compare.</p>
        ) : (
          <div className="diff mono">
            {f.hunks.map((h, i) => (
              <div key={i} className="hunk">
                <div className="hunk-head">{h.header}</div>
                {h.lines.map((l, j) => (
                  <div key={j} className={l.op === "+" ? "diff-add" : l.op === "-" ? "diff-del" : undefined}>
                    <span className="diff-sign">{l.op}</span>
                    <span className="diff-text">{l.text}</span>
                  </div>
                ))}
              </div>
            ))}
            {f.truncated && <div className="muted">Cut short here; open the file in the editor for the rest.</div>}
          </div>
        ))}
    </section>
  );
}

function MergeSheet({ thread: t, onClose }: { thread: Thread; onClose: () => void }) {
  const pre = useStore((s) => s.preflight[t.id]);
  const settings = useStore((s) => s.app?.worktreeSettings);
  const busy = useStore((s) => s.busy);
  const [strategy, setStrategy] = useState<MergeStrategy>("squash");
  const [message, setMessage] = useState<string | null>(null);
  const [removeWorktree, setRemoveWorktree] = useState(settings?.cleanup !== "never");
  const [deleteBranch, setDeleteBranch] = useState(settings?.deleteMergedBranches ?? true);
  const [archive, setArchive] = useState(true);
  useEffect(() => {
    if (pre && message === null) setMessage(pre.message);
  }, [pre, message]);

  const blocked = !pre || pre.checks.some((c) => !c.ok);
  const merge = () => {
    if (blocked || !message?.trim()) return;
    send({
      type: "mergeThread",
      id: t.id,
      strategy,
      message: message.trim(),
      removeWorktree,
      deleteBranch: removeWorktree && deleteBranch,
      archive,
    });
    onClose();
  };

  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div className="sheet" role="dialog" aria-label={`Merge ${t.name}`} onClick={(e) => e.stopPropagation()}>
        <h2>
          Merge into <span className="mono">{t.baseBranch}</span>
        </h2>
        <fieldset className="field">
          <legend className="field-label">HOW</legend>
          <div className="choice-grid">
            {(
              [
                ["squash", "Squash", "One commit on " + t.baseBranch],
                ["merge", "Merge commit", "Keeps the thread's commits"],
              ] as const
            ).map(([value, title, sub]) => (
              <label key={value} className="choice" data-selected={strategy === value}>
                <input type="radio" name="strategy" checked={strategy === value} onChange={() => setStrategy(value)} />
                <span className="choice-title">{title}</span>
                <span className="choice-sub">{sub}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <label className="field">
          <span className="field-label">COMMIT MESSAGE</span>
          <textarea className="text-input" rows={3} value={message ?? ""} onChange={(e) => setMessage(e.target.value)} />
          <span className="field-help">Uncommitted work in the worktree is committed to the thread's branch with this message first.</span>
        </label>
        <fieldset className="field">
          <legend className="field-label">AFTER MERGE</legend>
          <label className="check">
            <input type="checkbox" checked={removeWorktree} onChange={(e) => setRemoveWorktree(e.target.checked)} />
            Remove the worktree
          </label>
          <label className="check" data-disabled={!removeWorktree}>
            <input type="checkbox" checked={removeWorktree && deleteBranch} disabled={!removeWorktree} onChange={(e) => setDeleteBranch(e.target.checked)} />
            Delete the branch
          </label>
          <label className="check">
            <input type="checkbox" checked={archive} onChange={(e) => setArchive(e.target.checked)} />
            Archive the thread
          </label>
        </fieldset>
        <ul className="checks" aria-label="Before merging">
          {!pre ? (
            <li className="muted">Checking…</li>
          ) : (
            pre.checks.map((c) => (
              <li key={c.label} data-ok={c.ok}>
                <Icon name={c.ok ? "check" : "close"} size={12} />
                <span className="grow">
                  {c.label}
                  {c.detail && <span className="muted small"> · {c.detail}</span>}
                </span>
              </li>
            ))
          )}
        </ul>
        <div className="row">
          <button type="button" className="btn" disabled={blocked || !message?.trim() || !!busy} onClick={merge}>
            Merge
          </button>
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

function MergeOutcome({ thread: t }: { thread: Thread }) {
  const result = useStore((s) => s.mergeResults[t.id]);
  if (!result) return null;
  if (result.ok) {
    return (
      <section className="card merged">
        <div className="card-title">
          <Icon name="check" />
          Merged into {result.into}
        </div>
        <p className="small mono">
          {result.commit.slice(0, 7)} · {result.strategy === "squash" ? "squash" : "merge commit"} · just now
        </p>
        <ul className="digest small">
          {result.worktreeRemoved && <li>Worktree removed</li>}
          {result.branchDeleted && <li>Branch deleted</li>}
          {result.archived && <li>Thread archived</li>}
        </ul>
      </section>
    );
  }
  return (
    <section className="stopped">
      <div className="approval-title">
        <Icon name="info" />
        {result.message}
      </div>
      <p className="small muted">{t.baseBranch} is untouched; nothing was committed there.</p>
      {result.conflicts.length > 0 && (
        <ul className="digest small">
          {result.conflicts.map((f) => (
            <li key={f}>
              <code>{f}</code>
            </li>
          ))}
        </ul>
      )}
      {t.worktreePath && (
        <div className="row">
          <button type="button" className="btn btn-secondary" onClick={() => send({ type: "openWorktree", id: t.id, newWindow: true })}>
            <Icon name="window" />
            Open worktree
          </button>
        </div>
      )}
    </section>
  );
}
