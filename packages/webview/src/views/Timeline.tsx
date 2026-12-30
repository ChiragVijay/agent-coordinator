import { memo, useEffect, useRef, useState } from "react";
import { agentLabel, count, hasTurnInProgress, type Thread, type ThreadEvent } from "@agent-coordinator/core";
import { Ago } from "../components/Ago";
import { UserMessage } from "../components/Clamp";
import { unwrapped } from "../components/command";
import { focusComposer } from "../components/Composer";
import { placeFocus } from "../components/focus";
import { Icon } from "../components/Icon";
import { Markdown } from "../components/Markdown";
import { MessageFoot } from "../components/MessageFoot";
import { Problem } from "../components/notices";
import { FilePath } from "../components/FilePath";
import { Ring } from "../components/Ring";
import { DiffCount } from "../components/ThreadRow";
import { usePending } from "../components/usePending";
import { Worked, Working } from "../components/Working";
import { send } from "../host";
import { useStore } from "../store";

type Ev<T extends ThreadEvent["type"]> = Extract<ThreadEvent, { type: T }>;
type Step = Ev<"tool-call"> | Ev<"file-change">;
type Item = Step | Ev<"agent-message"> | Ev<"approval-request">;

/** What the agent did in one go: its steps, what it said in passing, and what the user allowed. */
interface Work {
  items: Item[];
  /** How long it took, without the time it waited for the user. */
  ms: number;
  turn: number;
}

/** One row: an event, or work folded together. `at` is where it starts in the log, which never changes. */
type Row = { at: number; event: ThreadEvent } | { at: number; work: Work };

/** The turn the log ends with. */
export interface Turn {
  number: number;
  since: string | null;
  /** How long it has waited for the user, in milliseconds. */
  waited: number;
  over: boolean;
}

/** What a log says beyond its rows, gathered in one go. */
export interface Reading {
  rows: Row[];
  decisions: Map<string, Ev<"approval-decision">>;
  /** Rows of sessions that replaced an earlier one, so the agent lost what was said before. */
  fresh: Set<number>;
  /** The error that stopped the thread, when nothing has happened since. */
  stoppedAt: number;
  turn: Turn;
}

/** Longer than this, what an agent says between two steps is an answer, not a word in passing, and stays in sight. */
export const PASSING = 400;

export function read(events: readonly ThreadEvent[]): Reading {
  const out: Reading = { rows: [], decisions: new Map(), fresh: new Set(), stoppedAt: -1, turn: { number: 0, since: null, waited: 0, over: true } };
  // Where each turn's last message and last step are. The last message is the answer, whatever comes after it.
  const last: { message: number; step: number }[] = [];
  let n = 0;
  let over = true;
  events.forEach((e, at) => {
    if (e.type === "approval-decision") out.decisions.set(e.payload.requestId, e);
    if (startsTurn(e, over)) n++;
    over = e.type === "turn-complete" || (over && e.type !== "user-message" && e.type !== "resumed" && e.type !== "turn-started");
    const turn = (last[n] ??= { message: -1, step: -1 });
    if (e.type === "agent-message") turn.message = at;
    if (e.type === "tool-call" || e.type === "file-change") turn.step = at;
  });

  const { turn } = out;
  let sessions = 0;
  let merged = false;
  let work: { row: Work; from: number; waited: number } | null = null;
  /** When what comes next began. */
  let from = events[0]?.ts ?? "";
  let asked = new Set<string>();
  let askedAt = "";
  const close = (ts: string) => {
    if (work) work.row.ms = Math.max(0, Date.parse(ts) - work.from - (turn.waited - work.waited));
    work = null;
  };

  events.forEach((e, at) => {
    if (startsTurn(e, turn.over)) {
      close(e.ts);
      Object.assign(turn, { number: turn.number + 1, since: e.ts, waited: 0, over: false } satisfies Turn);
      asked = new Set();
      from = e.ts;
    }
    const ends = last[turn.number]!;
    const passing = e.type === "agent-message" && at < ends.message && at < ends.step && e.payload.text.length <= PASSING;
    if (e.type === "approval-request") {
      if (!asked.size) askedAt = e.ts;
      asked.add(e.payload.requestId);
    }
    if (e.type === "tool-call" || e.type === "file-change" || passing || (e.type === "approval-request" && out.decisions.has(e.payload.requestId))) {
      if (!work) {
        work = { row: { items: [], ms: 0, turn: turn.number }, from: Date.parse(from), waited: turn.waited };
        out.rows.push({ at, work: work.row });
      }
      work.row.items.push(e as Item);
      work.row.ms = Math.max(0, Date.parse(e.ts) - work.from - (turn.waited - work.waited));
      return;
    }
    switch (e.type) {
      case "usage":
      case "model-changed": // The menu under the message box shows it.
      case "queued":
      case "marked-done": // The list and the menu show it.
      case "auto-resume": // So does the card at the foot of the page.
        return;
      case "turn-started":
        out.stoppedAt = -1;
        return;
      case "worktree-restored":
        out.stoppedAt = -1;
        break;
      case "approval-decision":
        if (asked.delete(e.payload.requestId) && !asked.size) turn.waited += Math.max(0, Date.parse(e.ts) - Date.parse(askedAt));
        return;
      case "session-started":
        out.stoppedAt = -1;
        if (!sessions++ || e.payload.resumed) return;
        out.fresh.add(at);
        break;
      case "user-message":
      case "resumed":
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
        turn.over = true;
        close(e.ts);
        // The answer above, or the work, says that it is done.
        if (e.payload.status === "completed" && !e.payload.error && (ends.message >= 0 || ends.step >= 0)) return;
        // The card above already says why the turn failed.
        const cause = events[out.stoppedAt];
        if (cause?.type === "error" && cause.payload.message === e.payload.error) return;
        break;
      }
    }
    close(e.ts);
    from = e.ts;
    out.rows.push({ at, event: e });
  });
  return out;
}

/** The user asks something, or the agent goes on by itself after it was done. */
const startsTurn = (e: ThreadEvent, over: boolean) => e.type === "user-message" || e.type === "resumed" || (over && e.type === "turn-started");

/** The stored history. Rows are memoised and keyed by their place in the log, so new events only add rows. */
export const Timeline = memo(function Timeline({
  thread,
  reading: log,
  elsewhere,
}: {
  thread: Thread;
  reading: Reading;
  /** Another VS Code window is running this turn; its approvals are answered there. */
  elsewhere: boolean;
}) {
  const agent = agentLabel(thread.agent);
  const open = !log.turn.over && hasTurnInProgress(thread);
  return log.rows.map((row, i) => {
    if ("work" in row) {
      const going = open && row.work.turn === log.turn.number;
      return (
        <WorkLog
          key={row.at}
          work={row.work}
          size={row.work.items.length}
          ms={row.work.ms}
          state={!going ? "over" : i === log.rows.length - 1 ? "latest" : "earlier"}
          decisions={log.decisions}
          threadId={thread.branch ? thread.id : null}
        />
      );
    }
    const e = row.event;
    if (e.type === "approval-request") {
      return thread.pendingApprovals.includes(e.payload.requestId) ? (
        <ApprovalCard key={row.at} threadId={thread.id} event={e} agent={agent} elsewhere={elsewhere} />
      ) : (
        <Decided key={row.at} event={e} decision={undefined} />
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
export function Streaming({ id, status, turn }: { id: string; status: Thread["status"]; turn: Turn }) {
  const live = useStore((s) => s.live[id]);
  // Codex announces a command before it asks to run it, so nothing is "running" while it waits.
  const working = status !== "awaiting-approval" && (status === "running" || !!live?.activity);
  return (
    <>
      {Object.entries(live?.text ?? {}).map(([itemId, text]) => (
        <div key={itemId} className="reply streaming">
          <Markdown text={text} />
        </div>
      ))}
      {working && <Working since={turn.over ? null : turn.since} waited={turn.waited} doing={live?.activity ?? null} />}
    </>
  );
}

/** While the agent works, this many of its latest steps are in sight. */
const IN_SIGHT = 3;

/**
 * Work, folded away. It says how long it took once the turn is over. Until then the latest steps
 * are in sight, and the ones before them a click away.
 */
const WorkLog = memo(
  function WorkLog({
    work,
    ms,
    state,
    decisions,
    threadId,
  }: {
    work: Work;
    /** `work` grows in place, so these two say when it has. */
    size: number;
    ms: number;
    state: "latest" | "earlier" | "over";
    decisions: Reading["decisions"];
    /** Null once there is nothing left to compare its files with. */
    threadId: string | null;
  }) {
    const [all, setAll] = useState(false);
    const list = (items: Item[]) =>
      items.map((e) => <WorkItem key={work.items.indexOf(e)} item={e} decision={e.type === "approval-request" ? decisions.get(e.payload.requestId) : undefined} threadId={threadId} />);
    if (state === "over") {
      const { files, added, removed } = edited(work.items);
      return (
        <Worked ms={ms} more={files > 0 && <DiffCount added={added} removed={removed} />}>
          {list(work.items)}
        </Worked>
      );
    }
    const hidden = state === "latest" ? Math.max(0, work.items.length - IN_SIGHT) : work.items.length;
    return (
      <div>
        {hidden > 0 && (
          <button type="button" className="line-btn" aria-expanded={all} onClick={() => setAll(!all)}>
            <Icon name="chevron" />
            {count(hidden, "earlier step")}
          </button>
        )}
        <ul className="step-list">{list(all ? work.items : work.items.slice(hidden))}</ul>
      </div>
    );
  },
  (a, b) => a.size === b.size && a.ms === b.ms && a.state === b.state && a.threadId === b.threadId,
);

function edited(items: readonly Item[]) {
  const files = new Set<string>();
  let added = 0;
  let removed = 0;
  for (const s of items) {
    if (s.type !== "file-change" || s.payload.status !== "completed") continue;
    for (const f of s.payload.files) {
      files.add(f.path);
      added += f.added;
      removed += f.removed;
    }
  }
  return { files: files.size, added, removed };
}

/** One step, on one line. A command shows what it printed on request. */
const WorkItem = memo(function WorkItem({ item: s, decision, threadId }: { item: Item; decision: Ev<"approval-decision"> | undefined; threadId: string | null }) {
  const [open, setOpen] = useState(false);
  if (s.type === "agent-message") {
    return (
      <li className="step-note">
        <Markdown text={s.payload.text} />
      </li>
    );
  }
  if (s.type === "approval-request") {
    return (
      <li className="step-line">
        <Decided event={s} decision={decision} />
      </li>
    );
  }
  if (s.type === "tool-call") {
    const { tool, title, status, exitCode, output } = s.payload;
    const line = (
      <>
        <Icon name={tool === "command" ? "terminal" : "tool"} />
        <code className="cut grow" title={title}>
          {unwrapped(title)}
        </code>
        <StepStatus status={status} exitCode={exitCode} />
      </>
    );
    return (
      <li>
        {output ? (
          <button type="button" className="step-line" aria-expanded={open} onClick={() => setOpen(!open)}>
            {line}
            <Icon name="chevron" />
          </button>
        ) : (
          <div className="step-line">{line}</div>
        )}
        {open && <pre className="well">{output}</pre>}
      </li>
    );
  }
  return (
    <li>
      {s.payload.files.map((f) => (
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
          {s.payload.status === "completed" ? <DiffCount added={f.added} removed={f.removed} /> : <StepStatus status={s.payload.status} exitCode={null} />}
        </div>
      ))}
    </li>
  );
});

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
  if (e.type === "user-message") return <UserMessage text={e.payload.text} ts={e.ts} from={e.payload.by === "coordinator" ? "From the coordinator" : undefined} />;
  if (e.type === "agent-message") {
    return (
      <div className="said reply">
        <Markdown text={e.payload.text} />
        <MessageFoot text={e.payload.text} ts={e.ts} />
      </div>
    );
  }
  if (e.type === "turn-complete") {
    const { status, error, limit } = e.payload;
    const label = limit ? "Paused" : status === "completed" ? "Done" : status === "interrupted" ? "Stopped" : "Failed";
    return (
      <p className="event">
        <span className={status === "failed" && !limit ? "failed" : undefined}>{error ? `${label}: ${error}` : label}</span> <Ago ts={e.ts} inWords />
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
      // One without a copy says where it works under its name. A task that had to wait gets its copy when it starts.
      return e.payload.worktreePath ? inCopyOf(e.payload.baseBranch) : null;
    case "worktree-created":
      return inCopyOf(e.payload.baseBranch);
    case "thread-renamed":
      return `Renamed to “${e.payload.name}”.`;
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
    case "setup":
      // The foot of the page has what the user can still do something about.
      return e.payload.result === "skipped" ? "Started without setting up its copy." : null;
    case "resumed":
      return e.payload.by === "app" ? "The plan has reset, so it went on by itself." : "You had it go on.";
    case "session-started":
      return fresh ? `${agent} started over here and does not remember the messages above.` : null;
    case "merged":
      return `Merged into ${e.payload.into} as ${e.payload.commit.slice(0, 7)} (${count(e.payload.files, "file")}).`;
    default:
      return null;
  }
}
