import { useEffect, useRef, useState } from "react";
import { agentLabel, type AgentStatus, count, type DiffStats, hasTurnInProgress, type Thread } from "@agent-coordinator/core";
import { formatBytes, formatTokens } from "../components/format";
import { Icon } from "../components/Icon";
import { LABELS, Ring } from "../components/Ring";
import { send } from "../host";
import { useStore } from "../store";
import { Timeline } from "./Timeline";

export function ThreadView({ id }: { id: string }) {
  const thread = useStore((s) => s.app?.threads.find((t) => t.id === id));
  const log = useStore((s) => s.events[id]);
  const live = useStore((s) => s.live[id]);
  const stats = useStore((s) => s.app?.stats[id]);
  const agentStatus = useStore((s) => s.app?.agents.find((a) => a.agent === thread?.agent));
  const bytes = useStore((s) => s.app?.worktreeUsage?.perThread[id]);
  const elsewhere = useStore((s) => s.app?.elsewhere.includes(id) ?? false);
  const busy = useStore((s) => s.busy);
  const go = useStore((s) => s.go);
  const openReview = useStore((s) => s.openReview);
  const [renaming, setRenaming] = useState(false);
  const bottom = useRef<HTMLDivElement>(null);
  const count = (log?.events.length ?? 0) + Object.values(live?.text ?? {}).join("").length;
  // Follow the conversation as it grows. A block body on purpose: newer Chromium returns a
  // Promise from scrollIntoView, and React would call a returned value as the effect's cleanup.
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end" });
  }, [count]);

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
        {t.usage && <UsageChip thread={t} account={agentStatus?.account ?? null} bytes={bytes} />}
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
            {log.skipped > 0 && (
              <p className="muted small">
                {log.skipped} damaged {log.skipped === 1 ? "line was" : "lines were"} skipped in this thread's log.
              </p>
            )}
            <Timeline thread={t} events={log.events} live={live} elsewhere={elsewhere} />
          </>
        )}
        <div ref={bottom} />
      </section>

      <footer className="thread-foot">
        {stats && !t.discarded && <DiffBar thread={t} stats={stats} onReview={() => openReview(t.id)} />}
        {!archived &&
          (elsewhere ? (
            <div className="notice" role="status">
              <Icon name="window" />
              <span>Running in another VS Code window. Answer it, stop it or send it messages there; it shows here as it goes.</span>
            </div>
          ) : (
            <Composer thread={t} agent={agentStatus} />
          ))}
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

function Composer({ thread: t, agent }: { thread: Thread; agent: AgentStatus | undefined }) {
  const [text, setText] = useState("");
  // The message stays in the box until the thread's log shows it, so a refused send loses nothing.
  const [sending, setSending] = useState(false);
  const asked = useStore((s) => s.events[t.id]?.events.filter((e) => e.type === "user-message").length ?? 0);
  const errorSeq = useStore((s) => s.errorSeq);
  const sentAt = useRef({ asked: 0, errorSeq: 0 });
  useEffect(() => {
    if (!sending) return;
    if (asked > sentAt.current.asked) {
      setText("");
      setSending(false);
    } else if (errorSeq > sentAt.current.errorSeq) setSending(false);
  }, [asked, errorSeq, sending]);
  const working = hasTurnInProgress(t);
  const ready = agent?.state === "ready";
  const label = agentLabel(t.agent);
  const canSend = ready && t.status === "idle" && !sending && text.trim().length > 0;
  const submit = () => {
    if (!canSend) return;
    sentAt.current = { asked, errorSeq };
    setSending(true);
    send({ type: "sendMessage", id: t.id, text: text.trim() });
  };
  if (!agent) return null;
  if (!ready) {
    return (
      <div className="notice">
        <Icon name="info" />
        <span className="grow">
          {agent.message ?? `${label} is not ready.`}
          {agent.fix && (
            <>
              {" "}
              Run <code>{agent.fix}</code>, then rescan.
            </>
          )}
        </span>
        {agent.state !== "coming-later" && (
          <button type="button" className="link" onClick={() => send({ type: "rescanAgents" })}>
            Rescan
          </button>
        )}
      </div>
    );
  }
  return (
    <div className="composer">
      <textarea
        aria-label={`Message ${label}`}
        placeholder={t.status === "paused" ? "Resume the thread to send a message" : `Ask ${label} to…`}
        rows={Math.min(8, Math.max(2, text.split("\n").length))}
        value={text}
        disabled={t.status === "paused"}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            submit();
          }
        }}
      />
      {working ? (
        <button type="button" className="btn btn-secondary" onClick={() => send({ type: "interruptTurn", id: t.id })}>
          <Icon name="pause" />
          Stop
        </button>
      ) : (
        <button type="button" className="btn" disabled={!canSend} onClick={submit}>
          Send
        </button>
      )}
    </div>
  );
}

function DiffBar({ thread: t, stats, onReview }: { thread: Thread; stats: DiffStats; onReview: () => void }) {
  return (
    <div className="diff-bar">
      <Icon name="branch" size={12} />
      <span className="grow">
        {count(stats.files, "file")}{" "}
        <span className="mono small">
          <span className="add">+{stats.added}</span> <span className="del">−{stats.removed}</span>
        </span>
        {t.merged && <span className="muted small"> · merged into {t.merged.into}</span>}
      </span>
      <button type="button" className="link" onClick={onReview}>
        {t.merged ? "Changes" : "Review"}
      </button>
      {!t.merged && t.status !== "archived" && (
        <button type="button" className="btn btn-secondary" onClick={onReview}>
          Merge…
        </button>
      )}
    </div>
  );
}

function UsageChip({ thread: t, account, bytes }: { thread: Thread; account: string | null; bytes: number | undefined }) {
  const [open, setOpen] = useState(false);
  const u = t.usage;
  if (!u) return null;
  const pct = u.contextWindow ? Math.round((u.contextTokens / u.contextWindow) * 100) : null;
  return (
    <span className="usage">
      <button type="button" className="chip chip-btn mono" aria-expanded={open} onClick={() => setOpen(!open)}>
        {formatTokens(u.contextTokens)}
        {pct !== null && ` · ${pct}%`}
      </button>
      {open && (
        <div className="popover" role="dialog" aria-label="Token use">
          <div className="pop-row">
            <span className="grow">Context</span>
            <span className="mono">
              {formatTokens(u.contextTokens)}
              {u.contextWindow ? ` of ${formatTokens(u.contextWindow)}` : ""}
            </span>
          </div>
          <table className="pop-table">
            <thead>
              <tr>
                <th />
                <th>This turn</th>
                <th>Thread</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Input</td>
                <td className="mono">{formatTokens(u.lastTurn.input)}</td>
                <td className="mono">{formatTokens(u.total.input)}</td>
              </tr>
              <tr>
                <td>Cached</td>
                <td className="mono">{formatTokens(u.lastTurn.cachedInput)}</td>
                <td className="mono">{formatTokens(u.total.cachedInput)}</td>
              </tr>
              <tr>
                <td>Output</td>
                <td className="mono">{formatTokens(u.lastTurn.output)}</td>
                <td className="mono">{formatTokens(u.total.output)}</td>
              </tr>
            </tbody>
          </table>
          <div className="pop-row">
            <span className="grow">Cost</span>
            <span>{account === "ChatGPT" ? "On your ChatGPT plan" : "Not reported by the agent"}</span>
          </div>
          {bytes !== undefined && (
            <div className="pop-row">
              <span className="grow">Worktree on disk</span>
              <span className="mono">{formatBytes(bytes)}</span>
            </div>
          )}
        </div>
      )}
    </span>
  );
}

function RenameField({ thread, onDone }: { thread: Thread; onDone: () => void }) {
  const [value, setValue] = useState(thread.name);
  const ref = useRef<HTMLInputElement>(null);
  // Enter, Escape and blur can each end the edit, and removing the field can fire a blur of
  // its own. Only the first one counts, so Escape never turns into a rename.
  const finished = useRef(false);
  useEffect(() => {
    ref.current?.select();
  }, []);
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
