import { memo, type ReactNode, useEffect, useRef, useState } from "react";
import { count, type DiffFile, diffStats, type MergeCheck, type MergeFailure, type Thread } from "@agent-coordinator/core";
import { DiffLine } from "../components/DiffLine";
import { ErrorBar } from "../components/ErrorBar";
import { FilePath } from "../components/FilePath";
import { placeFocus } from "../components/focus";
import { listed } from "../components/format";
import { Icon } from "../components/Icon";
import { Merging, Notice, Problem } from "../components/notices";
import { PageHead } from "../components/PageHead";
import { DiffCount } from "../components/ThreadRow";
import { markOf, useNow } from "../components/threads";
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
  const failure = useStore((s) => s.app?.mergeFailed[id]);
  const stats = useStore((s) => s.app?.stats[id]);
  const now = useNow();
  const go = useStore((s) => s.go);
  const startMerge = useStore((s) => s.startMerge);
  const [sheet, setSheet] = useState(false);
  const mergeButton = useRef<HTMLButtonElement>(null);
  const running = now.app.merging.includes(id);
  const [ran, setRan] = useState(running);
  if (ran !== running) {
    setRan(running);
    // The merge its sheet asked for is over, and this page says how it went.
    if (failure) setSheet(false);
  }
  // Read again whenever the thread's changes do, so the review is never of an older version.
  const version = stats && `${stats.files} ${stats.added} ${stats.removed}`;
  useEffect(() => {
    send({ type: "loadDiff", id });
  }, [id, version]);

  if (!thread) return <p className="muted pad">Loading…</p>;
  const files = entry?.diff?.files ?? [];
  const total = diffStats(files);
  const canMerge = !thread.merged && thread.status !== "archived" && files.length > 0;
  // Also when this page was built after the merge began, and there is no sheet to say so.
  const merging = running && !thread.merged;
  const toThread = () => go(back(screen));
  let lines = 0;

  return (
    <div className="screen">
      <PageHead
        back="Back to the thread"
        onBack={toThread}
        mark={markOf(now, thread)}
        title={thread.name}
        sub={
          files.length > 0 && (
            <>
              {count(total.files, "file")} changed <DiffCount {...total} />
            </>
          )
        }
      />
      <section className="scroll" aria-label="Changes">
        {/* The keyboard starts inside, where the arrow keys scroll. */}
        <div tabIndex={-1} data-autofocus="">
          {thread.merged ? (
            <Merged thread={thread}>
              {thread.status === "archived" && (
                <div className="row">
                  <button type="button" className="btn btn-secondary" onClick={() => go({ at: screen.from ?? "threads" })}>
                    {screen.from === "chat" ? "Back to the chat" : "Back to threads"}
                  </button>
                </div>
              )}
            </Merged>
          ) : (
            failure && !merging && <MergeFailed thread={thread} failure={failure} />
          )}
          {!entry ? (
            <p className="muted pad">Reading changes…</p>
          ) : entry.error ? (
            <div className="pad">
              <Notice>{entry.error}</Notice>
            </div>
          ) : files.length === 0 ? (
            !thread.merged && <p className="muted pad">No changes yet.</p>
          ) : (
            files.map((f) => {
              const open = lines < OPEN_LINES;
              lines += f.added + f.removed;
              return <FileDiff key={f.path} threadId={id} file={f} startOpen={open} />;
            })
          )}
        </div>
      </section>
      {merging ? (
        <footer className="foot bar">
          <Merging />
        </footer>
      ) : files.length > 0 && thread.status !== "archived" ? (
        <footer className="foot bar">
          <div className="row">
            {canMerge && (
              <button
                type="button"
                // When Codex can fix it, that is the way on, not the same merge again.
                className={failure && fixable(failure) ? "btn btn-secondary" : "btn"}
                ref={mergeButton}
                onClick={() => {
                  startMerge(id);
                  setSheet(true);
                }}
              >
                Merge…
              </button>
            )}
            <button type="button" className="btn btn-secondary" onClick={toThread}>
              Ask for changes
            </button>
          </div>
        </footer>
      ) : null}
      {sheet && canMerge && (
        <MergeSheet
          thread={thread}
          onClose={() => {
            setSheet(false);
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
    <section className="file" aria-label={f.path}>
      <div className="file-head">
        <button type="button" className="line-btn grow" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Icon name="chevron" />
          <FilePath path={f.path} title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path} />
          {kind && <span className="muted">{kind}</span>}
          <DiffCount added={f.added} removed={f.removed} />
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label={`Open ${f.path} in the diff editor`}
          title="Open in the diff editor"
          onClick={() => send({ type: "openDiffFile", id: threadId, path: f.path })}
        >
          <Icon name="open" />
        </button>
      </div>
      {open &&
        (f.binary ? (
          <p className="hunk-head">Not a text file. Open it in the editor to compare.</p>
        ) : (
          <>
            {f.hunks.map((h, i) => (
              <div key={i}>
                <div className="hunk-head">{place(h.header)}</div>
                {h.lines.map((l, j) => (
                  <DiffLine key={j} op={l.op}>
                    <Code text={l.text} />
                  </DiffLine>
                ))}
              </div>
            ))}
            {f.truncated && <p className="hunk-head">Cut short here. Open it in the editor for the rest.</p>}
          </>
        ))}
    </section>
  );
});

/** A line of code. Where it wraps, the rest of it sits a little further in than its start. */
function Code({ text }: { text: string }) {
  const indent = Math.min(text.length - text.trimStart().length, 12) + 2;
  return <code style={{ paddingLeft: `${indent}ch`, textIndent: `-${indent}ch` }}>{text}</code>;
}

/** Where a hunk starts, from git's `@@ -40,7 +40,19 @@ class Git {`: "Line 40, class Git {". */
function place(header: string): string {
  const at = /^@@ -(\d+)\S* \+(\d+)\S* @@ ?(.*)$/.exec(header);
  // A deleted file has no new lines to count.
  return at ? [`Line ${at[2] === "0" ? at[1] : at[2]}`, at[3]].filter(Boolean).join(", ") : header;
}

/**
 * The last step before a merge. A native modal dialog, so it takes the focus, keeps it, closes
 * on Escape and gives it back. Once the merge runs there is no way back, so there is no way out
 * either: it stays, and says that it is merging, until the host says how it went.
 */
function MergeSheet({ thread: t, onClose }: { thread: Thread; onClose: () => void }) {
  const pre = useStore((s) => s.preflight[t.id]);
  const settings = useStore((s) => s.app?.worktreeSettings);
  const typed = useStore((s) => s.drafts[mergeBox(t.id)]);
  const setDraft = useStore((s) => s.setDraft);
  const startMerge = useStore((s) => s.startMerge);
  const [separate, setSeparate] = useState(false);
  const [tidy, setTidy] = useState(settings?.cleanup !== "never");
  // Until the host reports an error; however else it ends, this sheet is gone.
  const [asked, merge] = usePending();
  const merging = useStore((s) => s.app?.merging.includes(t.id) ?? false) || asked;
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
  }, []);
  // The button that was pressed goes away, so the keyboard goes to the sheet. Escape is stopped
  // before the browser hears of it: a page may refuse only the first of two attempts to close.
  useEffect(() => {
    if (!merging) return;
    // It is in sight already. Scrolling to it would move the frames VS Code puts around this page.
    dialog.current?.focus({ preventScroll: true });
    const stay = (e: KeyboardEvent) => {
      if (e.key === "Escape") e.preventDefault();
    };
    window.addEventListener("keydown", stay);
    return () => window.removeEventListener("keydown", stay);
  }, [merging]);

  const deletesBranch = settings?.deleteMergedBranches ?? true;
  const message = typed ?? pre?.message ?? "";
  const failed = pre?.checks.filter((c) => !c.ok) ?? [];
  const conflict = isConflict(failed);
  // An old git cannot look ahead for conflicts; the check passes and says so.
  const uncertain = pre?.checks.find((c) => c.ok && c.detail)?.detail;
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
    <dialog
      ref={dialog}
      className="sheet"
      aria-labelledby="merge-title"
      tabIndex={-1}
      onClose={onClose}
      onClick={(e) => e.target === dialog.current && !merging && onClose()}
    >
      <form
        className="stack pad"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div>
          <h2 id="merge-title">Merge into {t.baseBranch}</h2>
          <div className="muted small" role="status">
            {merging ? <Merging /> : !pre ? "Checking that it can merge…" : conflict ? `It conflicts with ${t.baseBranch}.` : failed.length ? "Something is in the way." : `Ready. ${uncertain ?? `No conflicts with ${t.baseBranch}.`}`}
          </div>
        </div>
        {!merging && (
          <>
            {failed.length > 0 ? (
              <>
                <ul className="stack" aria-label="Before you can merge">
                  {failed.map((c) => (
                    <li key={c.label} className="card-head problem">
                      <Icon name="alert" />
                      <span className="grow wrap">{c.detail ?? c.label}</span>
                    </li>
                  ))}
                </ul>
                {conflict && <ConflictHelp thread={t} />}
              </>
            ) : (
              <>
                <label className="field">
                  <span className="label">Commit message</span>
                  <textarea
                    className="input"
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
                  <span className="grow">
                    Clean up after merge
                    <span className="muted small block">
                      {deletesBranch ? "Removes the thread's copy and branch, and archives the thread." : "Removes the thread's copy and archives the thread. The branch stays."}
                    </span>
                  </span>
                </label>
                <details>
                  <summary className="line-btn">
                    <Icon name="chevron" />
                    Options
                  </summary>
                  <label className="check">
                    <input type="checkbox" checked={separate} onChange={(e) => setSeparate(e.target.checked)} />
                    <span className="grow">
                      Keep the thread's own commits
                      <span className="muted small block">Adds a merge commit instead of one combined commit.</span>
                    </span>
                  </label>
                </details>
              </>
            )}
            <div className="row">
              {conflict ? (
                <AskToFix thread={t} ask={resolve(t, [])} />
              ) : failed.length > 0 ? (
                <button type="button" className="btn" onClick={() => startMerge(t.id)}>
                  Check again
                </button>
              ) : (
                // The sheet puts this where "Merge…" was: the second half of a double click is not a yes.
                <button type="submit" className="btn" disabled={!ready} onClick={(e) => e.detail > 1 && e.preventDefault()}>
                  {tidy ? "Merge and clean up" : "Merge"}
                </button>
              )}
              <button type="button" className="btn btn-quiet" onClick={onClose}>
                Cancel
              </button>
            </div>
          </>
        )}
        <ErrorBar />
      </form>
    </dialog>
  );
}

/** Conflicts alone are something the agent can sort out; the rest is up to the user. */
const isConflict = (checks: readonly MergeCheck[]) => checks.length === 1 && !!checks[0]?.label.startsWith("No conflicts");

const ConflictHelp = ({ thread: t }: { thread: Thread }) => (
  <p>Codex can bring {t.baseBranch} into this thread and sort the conflicts out.</p>
);

/** The most output that goes into a message. */
const MAX_OUTPUT = 10_000;

/** The end of what git or a hook printed, from the start of a line. That is where it says what is wrong. */
function ending(output: string): string {
  if (output.length <= MAX_OUTPUT) return output;
  const end = output.slice(-MAX_OUTPUT);
  return `…\n${end.slice(end.indexOf("\n") + 1)}`;
}

/** A failure that is in the thread's own work. The rest, such as changes in the user's folder, is up to the user. */
const fixable = (f: MergeFailure) => f.conflicts.length > 0 || f.output !== null;

const resolve = (t: Thread, files: readonly string[]) =>
  `Merge ${t.baseBranch} into this branch and resolve the conflicts${files.length ? ` in ${files.join(", ")}` : ""}.`;

const fix = (t: Thread, f: MergeFailure) =>
  f.conflicts.length > 0
    ? resolve(t, f.conflicts)
    : `This branch could not be merged into ${t.baseBranch}. ${f.message} Fix what caused it. The output:\n\n${ending(f.output ?? "")}`;

/** Hands a failed merge to the agent: this writes the message, and the user reads it and sends it. */
function AskToFix({ thread: t, ask }: { thread: Thread; ask: string }) {
  const go = useStore((s) => s.go);
  const setDraft = useStore((s) => s.setDraft);
  return (
    <button
      type="button"
      className="btn"
      onClick={() => {
        const box = threadBox(t.id);
        const typed = useStore.getState().drafts[box] ?? "";
        if (!typed.includes(ask)) setDraft(box, typed ? `${typed}\n${ask}` : ask);
        go(back(useStore.getState().screen));
      }}
    >
      Ask Codex to fix it
    </button>
  );
}

/** For the card that says what came of a merge. The sheet that asked for it is gone, and the keyboard with it. */
function useOutcome() {
  const card = useRef<HTMLElement>(null);
  useEffect(() => {
    // It is above the changes, which may have been scrolled away from it.
    card.current?.closest(".scroll")?.scrollTo({ top: 0 });
    return placeFocus(() => card.current);
  }, []);
  return card;
}

function Merged({ thread: t, children }: { thread: Thread; children: ReactNode }) {
  const result = useStore((s) => s.mergeResults[t.id]);
  const card = useOutcome();
  if (!t.merged) return null;
  const tidied = result?.ok
    ? [result.worktreeRemoved && "removed its copy", result.branchDeleted && "deleted the branch", result.archived && "archived the thread"].filter((x) => x !== false)
    : [];
  return (
    <div className="pad">
      <section className="card merged" role="status" ref={card} tabIndex={-1}>
        <div className="card-head">
          <Icon name="check" />
          <p className="grow">
            Merged into {t.merged.into} as <code>{t.merged.commit.slice(0, 7)}</code>.{tidied.length > 0 && ` Also ${listed(tidied)}.`}
          </p>
        </div>
        {children}
      </section>
    </div>
  );
}

function MergeFailed({ thread: t, failure: f }: { thread: Thread; failure: MergeFailure }) {
  const card = useOutcome();
  // What went wrong, and then what to do about it, when that is for the user to do.
  const [, title = f.message, advice] = /^(.+?\.)\s+([A-Z].*)$/s.exec(f.message) ?? [];
  return (
    <div className="pad" role="alert">
      <Problem title={title} ref={card}>
        <p>Nothing was merged. {t.baseBranch} is as it was.</p>
        {advice && <p>{advice}</p>}
        {f.output && <code className="well">{f.output}</code>}
        {f.conflicts.length > 0 && (
          <>
            <ul className="small">
              {f.conflicts.map((path) => (
                <li key={path}>{path}</li>
              ))}
            </ul>
            <ConflictHelp thread={t} />
          </>
        )}
        {fixable(f) && (
          <div className="row">
            <AskToFix thread={t} ask={fix(t, f)} />
          </div>
        )}
      </Problem>
    </div>
  );
}
