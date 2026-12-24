import { memo, useEffect, useRef, useState } from "react";
import { count, type DiffFile, diffStats, type MergeCheck, type Thread } from "@agent-coordinator/core";
import { ErrorBar } from "../components/ErrorBar";
import { FilePath } from "../components/FilePath";
import { Icon } from "../components/Icon";
import { Notice } from "../components/notices";
import { DiffCount } from "../components/ThreadRow";
import { usePending } from "../components/usePending";
import { send } from "../host";
import { back, type Screen } from "../screen";
import { mergeBox, threadBox, useStore } from "../store";

/** Files after this many changed lines start folded, so a large review opens fast. */
const OPEN_LINES = 400;

/** A thread's changes against its base branch, file by file, with the merge sheet. */
export function ReviewView({ screen }: { screen: Extract<Screen, { at: "thread" | "review" }> }) {
  const { id } = screen;
  const thread = useStore((s) => s.app?.threads.find((t) => t.id === id));
  const entry = useStore((s) => s.diffs[id]);
  const result = useStore((s) => s.mergeResults[id]);
  const stats = useStore((s) => s.app?.stats[id]);
  const go = useStore((s) => s.go);
  const startMerge = useStore((s) => s.startMerge);
  const [merging, setMerging] = useState(false);
  const mergeButton = useRef<HTMLButtonElement>(null);
  // Read again whenever the thread's changes do, so the review is never of an older version.
  const version = stats && `${stats.files} ${stats.added} ${stats.removed}`;
  useEffect(() => {
    send({ type: "loadDiff", id });
  }, [id, version]);

  if (!thread) return <p className="muted pad">Loading…</p>;
  const files = entry?.diff?.files ?? [];
  const total = diffStats(files);
  const canMerge = !thread.merged && thread.status !== "archived" && files.length > 0;
  const toThread = () => go(back(screen));
  let lines = 0;

  return (
    <div className="screen">
      <header className="page-head">
        <button type="button" className="icon-btn" aria-label="Back to the thread" onClick={toThread}>
          <Icon name="back" />
        </button>
        <div className="page-title">
          <h1 title={thread.name}>{thread.name}</h1>
          <span className="sub">
            {files.length > 0 ? (
              <>
                {count(total.files, "file")} changed since {thread.baseBranch} <DiffCount {...total} />
              </>
            ) : (
              `Changes since ${thread.baseBranch}`
            )}
          </span>
        </div>
      </header>
      <section className="scroll pad" aria-label="Changes" tabIndex={0} data-autofocus="">
        {thread.merged ? <Merged thread={thread} /> : result && !result.ok && <MergeFailed thread={thread} message={result.message} conflicts={result.conflicts} />}
        {!entry ? (
          <p className="muted">Reading changes…</p>
        ) : entry.error ? (
          <Notice>{entry.error}</Notice>
        ) : files.length === 0 ? (
          !thread.merged && <p className="muted">No changes yet.</p>
        ) : (
          files.map((f) => {
            const open = lines < OPEN_LINES;
            lines += f.added + f.removed;
            return <FileDiff key={f.path} threadId={id} file={f} startOpen={open} />;
          })
        )}
      </section>
      <footer className="foot">
        <div className="row">
          {canMerge && (
            <button
              type="button"
              className="btn"
              ref={mergeButton}
              onClick={() => {
                startMerge(id);
                setMerging(true);
              }}
            >
              Merge…
            </button>
          )}
          {thread.status === "archived" ? (
            <button type="button" className="btn btn-secondary" onClick={() => go({ at: screen.from ?? "threads" })}>
              {screen.from === "chat" ? "Back to the chat" : "Back to threads"}
            </button>
          ) : (
            files.length > 0 && (
              <button type="button" className="btn btn-secondary" onClick={toThread}>
                Ask for changes
              </button>
            )
          )}
        </div>
      </footer>
      {merging && canMerge && (
        <MergeSheet
          thread={thread}
          onClose={() => {
            setMerging(false);
            mergeButton.current?.focus();
          }}
        />
      )}
    </div>
  );
}

const FileDiff = memo(function FileDiff({ threadId, file: f, startOpen }: { threadId: string; file: DiffFile; startOpen: boolean }) {
  const [open, setOpen] = useState(startOpen);
  const kind = { add: "new", delete: "deleted", rename: "renamed", update: null }[f.kind];
  return (
    <section className="file-diff" aria-label={f.path}>
      <div className="file-head">
        <button type="button" className="disclosure" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Icon name="chevron" size={12} />
          <FilePath path={f.path} title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path} />
          {kind && <span className="muted small">{kind}</span>}
          <DiffCount added={f.added} removed={f.removed} />
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label={`Open ${f.path} in the diff editor`}
          title="Open in the diff editor"
          onClick={() => send({ type: "openDiffFile", id: threadId, path: f.path })}
        >
          <Icon name="window" size={12} />
        </button>
      </div>
      {open &&
        (f.binary ? (
          <p className="muted small pad">Not a text file. Open it in the editor to compare.</p>
        ) : (
          <div className="diff mono">
            {f.hunks.map((h, i) => (
              <div key={i} className="hunk">
                <div className="hunk-head">{place(h.header)}</div>
                {h.lines.map((l, j) => (
                  <div key={j} className={l.op === "+" ? "diff-add" : l.op === "-" ? "diff-del" : undefined}>
                    <span className="diff-sign">{l.op}</span>
                    <span className="diff-text">{l.text}</span>
                  </div>
                ))}
              </div>
            ))}
            {f.truncated && <div className="muted pad">Cut short here. Open the file in the editor for the rest.</div>}
          </div>
        ))}
    </section>
  );
});

/** Where a hunk starts, from git's `@@ -40,7 +40,19 @@ class Git {`: "Line 40  class Git {". */
function place(header: string): string {
  const at = /^@@ -(\d+)\S* \+(\d+)\S* @@ ?(.*)$/.exec(header);
  // A deleted file has no new lines to count.
  return at ? `Line ${at[2] === "0" ? at[1] : at[2]}  ${at[3]}` : header;
}

/**
 * The last step before a merge. A native modal dialog, so it takes the focus, keeps it, closes
 * on Escape and gives it back.
 */
function MergeSheet({ thread: t, onClose }: { thread: Thread; onClose: () => void }) {
  const pre = useStore((s) => s.preflight[t.id]);
  const settings = useStore((s) => s.app?.worktreeSettings);
  const result = useStore((s) => s.mergeResults[t.id]);
  const typed = useStore((s) => s.drafts[mergeBox(t.id)]);
  const setDraft = useStore((s) => s.setDraft);
  const startMerge = useStore((s) => s.startMerge);
  const [separate, setSeparate] = useState(false);
  const [tidy, setTidy] = useState(settings?.cleanup !== "never");
  const [merging, merge] = usePending(result);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
  }, []);
  // The page behind says how it went.
  useEffect(() => {
    if (result) onClose();
  }, [result, onClose]);

  const deletesBranch = settings?.deleteMergedBranches ?? true;
  const message = typed ?? pre?.message ?? "";
  const failed = pre?.checks.filter((c) => !c.ok) ?? [];
  const ready = !!pre && failed.length === 0 && message.trim().length > 0 && !merging;
  const submit = () => {
    if (!ready) return;
    merge();
    send({
      type: "mergeThread",
      id: t.id,
      strategy: separate ? "merge" : "squash",
      message: message.trim(),
      removeWorktree: tidy,
      deleteBranch: tidy && deletesBranch,
      archive: tidy,
    });
  };

  return (
    <dialog ref={dialog} className="sheet" aria-labelledby="merge-title" onClose={onClose} onClick={(e) => e.target === dialog.current && onClose()}>
      <form
        className="stack pad"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <h2 id="merge-title">
          Merge into <span className="mono">{t.baseBranch}</span>
        </h2>
        {failed.length > 0 ? (
          <Failed thread={t} checks={failed} />
        ) : (
          <>
            <label className="field">
              <span className="label">Commit message</span>
              <textarea
                className="text-input"
                rows={2}
                maxLength={10_000}
                value={message}
                onChange={(e) => setDraft(mergeBox(t.id), e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit();
                }}
              />
            </label>
            <label className="check">
              <input type="checkbox" checked={tidy} onChange={(e) => setTidy(e.target.checked)} />
              <span>
                Clean up after merge
                <span className="muted small block">
                  {deletesBranch ? "Removes its worktree and branch, and archives the thread." : "Removes its worktree and archives the thread. The branch stays."}
                </span>
              </span>
            </label>
            <details className="options">
              <summary>Options</summary>
              <label className="check">
                <input type="checkbox" checked={separate} onChange={(e) => setSeparate(e.target.checked)} />
                <span>
                  Keep the thread's own commits
                  <span className="muted small block">Adds a merge commit instead of one combined commit.</span>
                </span>
              </label>
            </details>
          </>
        )}
        <p className="muted small" role="status">
          {merging ? "Merging…" : !pre ? "Checking that it can merge…" : failed.length === 0 && `Ready. No conflicts with ${t.baseBranch}.`}
        </p>
        <div className="row">
          {failed.length > 0 ? (
            <button type="button" className={isConflict(failed) ? "btn btn-secondary" : "btn"} onClick={() => startMerge(t.id)}>
              Check again
            </button>
          ) : (
            <button type="submit" className="btn" disabled={!ready}>
              Merge
            </button>
          )}
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
        </div>
        <ErrorBar />
      </form>
    </dialog>
  );
}

/** Conflicts alone are something the agent can sort out; the rest is up to the user. */
const isConflict = (checks: readonly MergeCheck[]) => checks.length === 1 && !!checks[0]?.label.startsWith("No conflicts");

/** What stands in the way, in the host's words, which say what to do about it. */
function Failed({ thread, checks }: { thread: Thread; checks: readonly MergeCheck[] }) {
  return (
    <>
      <ul className="failed-checks" aria-label="Before you can merge">
        {checks.map((c) => (
          <li key={c.label}>{c.detail ?? c.label}</li>
        ))}
      </ul>
      {isConflict(checks) && <ResolveConflicts thread={thread} files={[]} />}
    </>
  );
}

/** Hands a conflict to the agent: it writes the message, and the user reads it and sends it. */
function ResolveConflicts({ thread: t, files }: { thread: Thread; files: readonly string[] }) {
  const go = useStore((s) => s.go);
  const setDraft = useStore((s) => s.setDraft);
  return (
    <div className="stack">
      <p className="muted">Nothing was merged. Codex can bring {t.baseBranch} into this thread and sort the conflicts out.</p>
      <div className="row">
        <button
          type="button"
          className="btn"
          onClick={() => {
            const box = threadBox(t.id);
            const typed = useStore.getState().drafts[box];
            const ask = `Merge ${t.baseBranch} into this branch and resolve the conflicts${files.length ? ` in ${files.join(", ")}` : ""}.`;
            setDraft(box, typed ? `${typed}\n${ask}` : ask);
            go(back(useStore.getState().screen));
          }}
        >
          Ask Codex to fix it
        </button>
      </div>
    </div>
  );
}

function Merged({ thread: t }: { thread: Thread }) {
  const result = useStore((s) => s.mergeResults[t.id]);
  const note = useRef<HTMLElement>(null);
  // The sheet that asked for the merge is gone, and the keyboard with it.
  useEffect(() => {
    if (document.activeElement === document.body) note.current?.focus();
  }, []);
  if (!t.merged) return null;
  const tidied = result?.ok
    ? [result.worktreeRemoved && "removed the worktree", result.branchDeleted && "deleted the branch", result.archived && "archived the thread"].filter(Boolean)
    : [];
  return (
    <section className="merged" role="status" ref={note} tabIndex={-1}>
      <Icon name="check" />
      <span>
        Merged into {t.merged.into} as <code>{t.merged.commit.slice(0, 7)}</code>.
        {tidied.length > 0 && ` Also ${tidied.join(", ").replace(/, ([^,]*)$/, " and $1")}.`}
      </span>
    </section>
  );
}

function MergeFailed({ thread, message, conflicts }: { thread: Thread; message: string; conflicts: readonly string[] }) {
  return (
    <section className="stopped" role="alert">
      <strong>{message}</strong>
      {conflicts.length > 0 ? (
        <>
          <ul className="failed-checks">
            {conflicts.map((f) => (
              <li key={f}>
                <code>{f}</code>
              </li>
            ))}
          </ul>
          <ResolveConflicts thread={thread} files={conflicts} />
        </>
      ) : (
        <p className="muted">Nothing was merged; {thread.baseBranch} is as it was.</p>
      )}
    </section>
  );
}
