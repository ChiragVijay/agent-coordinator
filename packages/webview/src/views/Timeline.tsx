import { memo, useEffect, useMemo, useRef, useState } from "react";
import { agentLabel, count, hasCopy, type Thread, type ThreadEvent } from "@agent-coordinator/core";
import { Ago } from "../components/Ago";
import { UserMessage } from "../components/Clamp";
import { unwrapped } from "../components/command";
import { focusComposer } from "../components/Composer";
import { placeFocus } from "../components/focus";
import { Icon } from "../components/Icon";
import { Markdown } from "../components/Markdown";
import { Activity, Problem } from "../components/notices";
import { FilePath } from "../components/FilePath";
import { Ring } from "../components/Ring";
import { DiffCount } from "../components/ThreadRow";
import { usePending } from "../components/usePending";
import { send } from "../host";
import { useStore } from "../store";

type Ev<T extends ThreadEvent["type"]> = Extract<ThreadEvent, { type: T }>;
type Step = Ev<"tool-call"> | Ev<"file-change">;

/** One row: an event, or a run of tool steps folded together. `at` is where it starts in the log, which never changes. */
type Row = { at: number; event: Exclude<ThreadEvent, Step> } | { at: number; steps: Step[] };

/** What a log says beyond its rows, gathered in one pass. */
interface Reading {
  rows: Row[];
  decisions: Map<string, Ev<"approval-decision">>;
  /** Rows of sessions that replaced an earlier one, so the agent lost what was said before. */
  fresh: Set<number>;
  /** The error that stopped the thread, when nothing has happened since. */
  stoppedAt: number;
}

export function read(events: readonly ThreadEvent[]): Reading {
  const out: Reading = { rows: [], decisions: new Map(), fresh: new Set(), stoppedAt: -1 };
  let sessions = 0;
  let merged = false;
  events.forEach((e, at) => {
    switch (e.type) {
      case "tool-call":
      case "file-change": {
        const last = out.rows.at(-1);
        if (last && "steps" in last) last.steps.push(e);
        else out.rows.push({ at, steps: [e] });
        return;
      }
      case "usage":
        return;
      case "turn-started":
        out.stoppedAt = -1;
        return;
      case "approval-decision":
        out.decisions.set(e.payload.requestId, e);
        return;
      case "session-started":
        if (sessions++ && !e.payload.resumed) out.fresh.add(at);
        out.stoppedAt = -1;
        break;
      case "user-message":
        out.stoppedAt = -1;
        merged = false;
        break;
      case "merged":
        merged = true;
        break;
      case "status-changed":
      case "worktree-removed":
        // Being merged is what happened to it. That it was tidied up afterwards is what the foot of the page says.
        if (merged && (e.type === "worktree-removed" || e.payload.status === "archived")) return;
        break;
      case "error":
        out.stoppedAt = at;
        break;
      case "turn-complete": {
        // The card above already says why the turn failed.
        const cause = events[out.stoppedAt];
        if (cause?.type === "error" && cause.payload.message === e.payload.error) return;
        break;
      }
    }
    out.rows.push({ at, event: e });
  });
  return out;
}

/** The stored history. Rows are memoised and keyed by their place in the log, so new events only add rows. */
export const Timeline = memo(function Timeline({
  thread,
  events,
  elsewhere,
}: {
  thread: Thread;
  events: readonly ThreadEvent[];
  /** Another VS Code window is running this turn; its approvals are answered there. */
  elsewhere: boolean;
}) {
  const log = useMemo(() => read(events), [events]);
  const agent = agentLabel(thread.agent);
  return log.rows.map((row) => {
    if ("steps" in row) return <Steps key={row.at} steps={row.steps} threadId={thread.branch ? thread.id : null} />;
    const e = row.event;
    if (e.type === "approval-request") {
      const id = e.payload.requestId;
      return thread.pendingApprovals.includes(id) ? (
        <ApprovalCard key={row.at} threadId={thread.id} event={e} agent={agent} elsewhere={elsewhere} />
      ) : (
        <Decided key={row.at} event={e} decision={log.decisions.get(id)} />
      );
    }
    if (e.type === "error") {
      const latest = row.at === log.stoppedAt;
      return (
        <ErrorCard key={row.at} threadId={thread.id} event={e} latest={latest} canRestart={latest && thread.status === "idle" && !elsewhere} />
      );
    }
    return <EventRow key={row.at} event={e} agent={agent} fresh={log.fresh.has(row.at)} />;
  });
});

/** The reply as it arrives, and what the agent is doing. The only part that follows every token. */
export function Streaming({ id, status, agent }: { id: string; status: Thread["status"]; agent: string }) {
  const live = useStore((s) => s.live[id]);
  const texts = Object.entries(live?.text ?? {});
  // Codex announces a command before it asks to run it, so nothing is "running" while it waits.
  const doing = status === "awaiting-approval" ? null : (live?.activity ?? (status === "running" && !texts.length ? `${agent} is working` : null));
  return (
    <>
      {texts.map(([itemId, text]) => (
        <div key={itemId} className="reply streaming">
          <Markdown text={text} />
        </div>
      ))}
      {doing && <Activity text={doing} />}
    </>
  );
}

const Steps = memo(
  function Steps({ steps, threadId }: { steps: Step[]; /** Null once there is nothing left to compare its files with. */ threadId: string | null }) {
    const [open, setOpen] = useState(false);
    const commands = steps.filter((s) => s.type === "tool-call" && s.payload.tool === "command").length;
    const tools = steps.filter((s) => s.type === "tool-call" && s.payload.tool !== "command").length;
    const files = new Set<string>();
    let added = 0;
    let removed = 0;
    for (const s of steps) {
      if (s.type !== "file-change" || s.payload.status !== "completed") continue;
      for (const f of s.payload.files) {
        files.add(f.path);
        added += f.added;
        removed += f.removed;
      }
    }
    const parts = [
      commands && `ran ${count(commands, "command")}`,
      files.size && `edited ${count(files.size, "file")}`,
      tools && `used ${count(tools, "tool")}`,
    ].filter(Boolean) as string[];
    const summary = parts.join(", ") || "did some work";
    const failed = steps.filter((s) => s.payload.status === "failed").length;

    return (
      <div>
        <button type="button" className="line-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Icon name="chevron" />
          <span>
            {summary.charAt(0).toUpperCase() + summary.slice(1)}
            {failed > 0 && (
              <>
                , <span className="failed">{failed} failed</span>
              </>
            )}{" "}
            {files.size > 0 && <DiffCount added={added} removed={removed} />}
          </span>
        </button>
        {open && (
          <ul className="step-list">
            {steps.map((s, i) => (
              <li key={i}>
                {s.type === "tool-call" ? (
                  <>
                    <div className="step-line">
                      <Icon name={s.payload.tool === "command" ? "terminal" : "tool"} />
                      <code className="cut grow" title={s.payload.title}>
                        {unwrapped(s.payload.title)}
                      </code>
                      <StepStatus status={s.payload.status} exitCode={s.payload.exitCode} />
                    </div>
                    {s.payload.output && <pre className="well">{s.payload.output}</pre>}
                  </>
                ) : (
                  s.payload.files.map((f) => (
                    <div key={f.path} className="step-line">
                      <Icon name="file" />
                      {threadId && s.payload.status === "completed" ? (
                        <button
                          type="button"
                          className="line-btn grow"
                          aria-label={`Open ${f.path} in the diff editor`}
                          onClick={() => send({ type: "openDiffFile", id: threadId, path: f.path })}
                        >
                          <FilePath path={f.path} title={`${f.path}\nOpen in the diff editor`} />
                        </button>
                      ) : (
                        <FilePath path={f.path} />
                      )}
                      {s.payload.status === "completed" ? (
                        <DiffCount added={f.added} removed={f.removed} />
                      ) : (
                        <StepStatus status={s.payload.status} exitCode={null} />
                      )}
                    </div>
                  ))
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  },
  // A stored step never changes, so a run of them differs only when it grows.
  (a, b) => a.steps.length === b.steps.length && a.threadId === b.threadId,
);

function StepStatus({ status, exitCode }: { status: string; exitCode: number | null }) {
  if (status === "completed") return null;
  return <span className={status === "failed" ? "failed" : "muted"}>{exitCode ? `${status}, exit ${exitCode}` : status}</span>;
}

/**
 * Something the agent may not do on its own: it leaves its sandbox, or cannot be undone. The card
 * says what, why in the agent's words, and exactly which command. Nothing happens until the user answers.
 */
function ApprovalCard({
  threadId,
  event: e,
  agent,
  elsewhere,
}: {
  threadId: string;
  event: Ev<"approval-request">;
  agent: string;
  elsewhere: boolean;
}) {
  const [always, setAlways] = useState(false);
  const [answering, start] = usePending();
  const card = useRef<HTMLElement>(null);
  // Brings the keyboard to the card, unless it is in use: a keystroke meant for a message must
  // not answer. It goes to the card and not to Allow, so a stray space or Enter runs nothing.
  useEffect(() => placeFocus(() => card.current), []);
  const { kind, title, reason } = e.payload;
  const command = kind === "command";
  const [ask, input] = command ? ["run this command", title] : split(title, kind === "other");
  const answer = (decision: "allow" | "allow-always" | "deny") => {
    if (elsewhere || answering) return;
    start();
    send({ type: "respondApproval", id: threadId, requestId: e.payload.requestId, decision });
    focusComposer();
  };
  const allow = () => answer(always ? "allow-always" : "allow");
  return (
    <section
      ref={card}
      className="card"
      aria-label="Approval needed"
      tabIndex={-1}
      data-autofocus=""
      onKeyDown={(ev) => {
        if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) allow();
      }}
    >
      <div className="card-head">
        <Ring mark={elsewhere ? "running" : "needs-you"} />
        <strong className="grow">
          {agent} wants to {ask}
        </strong>
      </div>
      {input && <code className="well">{input}</code>}
      {reason && <p>{kind === "other" ? reason : `${agent} says: ${reason}`}</p>}
      {command && !elsewhere && <p className="muted small">If you allow it, it can also reach the network and files outside the task's folder.</p>}
      {!elsewhere && (
        <>
          {command && (
            <label className="check">
              <input type="checkbox" checked={always} onChange={(ev) => setAlways(ev.target.checked)} />
              Don't ask again for this exact command until {agent} restarts
            </label>
          )}
          <div className="row">
            <button type="button" className="btn" title="Ctrl+Enter or ⌘Enter" disabled={answering} onClick={allow}>
              Allow
            </button>
            <button type="button" className="btn btn-secondary" disabled={answering} onClick={() => answer("deny")}>
              Deny
            </button>
          </div>
        </>
      )}
    </section>
  );
}

/**
 * The host's description of a request, as the end of "Codex wants to ...". What a tool is given
 * ("Use github · create_issue with {...}") can be long and reads as code, so it comes apart.
 */
function split(title: string, tool: boolean): [ask: string, input?: string] {
  const at = tool ? title.indexOf(" with {") : -1;
  const ask = title.charAt(0).toLowerCase() + title.slice(1);
  return at < 0 ? [ask] : [ask.slice(0, at), title.slice(at + " with ".length)];
}

const Decided = memo(function Decided({ event: e, decision }: { event: Ev<"approval-request">; decision: Ev<"approval-decision"> | undefined }) {
  const d = decision?.payload.decision;
  const text = d === "deny" ? "You denied" : d === "allow-always" ? "You always allow" : d === "allow" ? "You allowed" : "Not answered:";
  const { kind, title } = e.payload;
  return <p className="event">{kind === "command" ? <>{text} <code title={title}>{unwrapped(title)}</code></> : `${text.replace(":", "")}: ${title}`}</p>;
});

const ErrorCard = memo(function ErrorCard({
  threadId,
  event: e,
  latest,
  canRestart,
}: {
  threadId: string;
  event: Ev<"error">;
  latest: boolean;
  canRestart: boolean;
}) {
  const [restarting, restart] = usePending(latest);
  return (
    <Problem title={e.payload.message}>
      {e.payload.detail && <code className="well">{e.payload.detail}</code>}
      {latest && (
        <div className="row">
          {canRestart && (
            <button
              type="button"
              className="btn btn-secondary"
              disabled={restarting}
              onClick={() => {
                restart();
                send({ type: "restartSession", id: threadId });
              }}
            >
              Restart Codex
            </button>
          )}
          <button type="button" className="btn btn-quiet" onClick={() => send({ type: "openLogs" })}>
            Open logs
          </button>
        </div>
      )}
    </Problem>
  );
});

const EventRow = memo(function EventRow({ event: e, agent, fresh }: { event: ThreadEvent; agent: string; fresh: boolean }) {
  if (e.type === "user-message") return <UserMessage text={e.payload.text} from={e.payload.by === "coordinator" ? "From the coordinator" : undefined} />;
  if (e.type === "agent-message") {
    return (
      <div className="reply">
        <Markdown text={e.payload.text} />
      </div>
    );
  }
  if (e.type === "turn-complete") {
    const { status, error } = e.payload;
    const label = status === "completed" ? "Done" : status === "interrupted" ? "Stopped" : "Failed";
    return (
      <p className="event">
        <span className={status === "failed" ? "failed" : undefined}>{error ? `${label}: ${error}` : label}</span> <Ago ts={e.ts} inWords />
      </p>
    );
  }
  const text = describe(e, agent, fresh);
  return text ? <p className="event">{text}</p> : null;
});

const inCopyOf = (branch: string) => `Started from ${branch}, in its own copy of the repo.`;

function describe(e: ThreadEvent, agent: string, fresh: boolean): string | null {
  switch (e.type) {
    case "thread-created":
      if (!hasCopy(e.payload)) return e.payload.place === "folder" ? "Works in your folder." : "Reads your folder, and cannot change it.";
      // A task that had to wait gets its copy when it starts.
      return e.payload.worktreePath ? inCopyOf(e.payload.baseBranch) : null;
    case "worktree-created":
      return inCopyOf(e.payload.baseBranch);
    case "thread-renamed":
      return `Renamed to “${e.payload.name}”.`;
    case "model-changed": // The menu under the message box shows it.
      return null;
    case "status-changed":
      return { idle: "Restored.", archived: "Archived.", running: null, "awaiting-approval": null }[e.payload.status];
    case "worktree-removed": {
      if (e.payload.discarded) return `Discarded: its copy${e.payload.branchDeleted ? " and branch were" : " was"} deleted.`;
      if (e.payload.reason === "unchanged") return "It changed nothing, so its copy was removed.";
      return e.payload.branchDeleted ? "Its copy and branch were removed." : "Its copy was removed. The branch is kept.";
    }
    case "worktree-kept":
      return e.payload.reason;
    case "worktree-restored":
      return "Its copy was created again from the branch.";
    case "session-started":
      return fresh ? `${agent} started over here and does not remember the messages above.` : null;
    case "merged":
      return `Merged into ${e.payload.into} as ${e.payload.commit.slice(0, 7)} (${count(e.payload.files, "file")}).`;
    default:
      return null;
  }
}
