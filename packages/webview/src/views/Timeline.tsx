import { useEffect, useRef, useState } from "react";
import { agentLabel, count, type Thread, type ThreadEvent } from "@agent-coordinator/core";
import { Icon } from "../components/Icon";
import { ago } from "../components/time";
import { send } from "../host";
import type { Live } from "../store";

type Ev<T extends ThreadEvent["type"]> = Extract<ThreadEvent, { type: T }>;
type Step = Ev<"tool-call"> | Ev<"file-change">;

/** Timeline items: one event, or a run of tool steps folded into one row. */
type Item = { kind: "event"; event: ThreadEvent } | { kind: "steps"; steps: Step[] };

function group(events: readonly ThreadEvent[]): Item[] {
  const items: Item[] = [];
  for (const e of events) {
    if (e.type === "tool-call" || e.type === "file-change") {
      const last = items.at(-1);
      if (last?.kind === "steps") last.steps.push(e);
      else items.push({ kind: "steps", steps: [e] });
    } else {
      items.push({ kind: "event", event: e });
    }
  }
  return items;
}

/** Approval requests that are still waiting: no decision yet and the turn has not ended since. */
export function Timeline({
  thread,
  events,
  live,
  elsewhere = false,
}: {
  thread: Thread;
  events: readonly ThreadEvent[];
  live: Live | undefined;
  /** Another VS Code window is running this turn; its approvals are answered there. */
  elsewhere?: boolean;
}) {
  const pending = new Set(thread.pendingApprovals);
  const decisions = new Map<string, Ev<"approval-decision">>();
  for (const e of events) if (e.type === "approval-decision") decisions.set(e.payload.requestId, e);
  const lastError = lastIndex(events, (e) => e.type === "error");
  const lastTurn = lastIndex(events, (e) => e.type === "turn-started" || e.type === "user-message");
  const agent = agentLabel(thread.agent);

  return (
    <>
      {group(events).map((item, i) => {
        if (item.kind === "steps") return <Steps key={i} steps={item.steps} />;
        const e = item.event;
        const index = events.indexOf(e);
        switch (e.type) {
          case "user-message":
            return (
              <div key={i} className="msg msg-user">
                {e.payload.text}
              </div>
            );
          case "agent-message":
            return (
              <div key={i} className="msg msg-agent">
                {e.payload.text}
              </div>
            );
          case "approval-request":
            return pending.has(e.payload.requestId) ? (
              <ApprovalCard key={i} thread={thread} event={e} elsewhere={elsewhere} />
            ) : (
              <Decided key={i} event={e} decision={decisions.get(e.payload.requestId)} />
            );
          case "approval-decision":
          case "usage":
          case "turn-started":
            return null;
          case "turn-complete":
            return <TurnEnd key={i} event={e} />;
          case "error":
            return (
              <ErrorCard key={i} thread={thread} event={e} agent={agent} latest={index === lastError && index > lastTurn} />
            );
          default: {
            const text = describe(e, agent);
            return text ? <EventRow key={i} event={e} text={text} /> : null;
          }
        }
      })}
      {live &&
        Object.entries(live.text).map(([id, text]) => (
          <div key={id} className="msg msg-agent">
            {text}
            <span className="caret" aria-hidden="true" />
          </div>
        ))}
      {(thread.status === "running" || live?.activity) && (
        <div className="activity" role="status">
          <span className="spinner" aria-hidden="true" />
          {live?.activity ?? `${agent} is working`}
        </div>
      )}
    </>
  );
}

function lastIndex<T>(list: readonly T[], test: (x: T) => boolean): number {
  for (let i = list.length - 1; i >= 0; i--) if (test(list[i] as T)) return i;
  return -1;
}

function Steps({ steps }: { steps: Step[] }) {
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
  const failed = steps.some((s) => s.payload.status === "failed");

  return (
    <div className="steps">
      <button type="button" className="steps-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={open ? "chev open" : "chev"}>
          <Icon name="chevron" size={12} />
        </span>
        <span className="grow">{summary.charAt(0).toUpperCase() + summary.slice(1)}</span>
        {files.size > 0 && (
          <span className="mono small">
            <span className="add">+{added}</span> <span className="del">−{removed}</span>
          </span>
        )}
        {failed && <span className="pill pill-err">failed</span>}
      </button>
      {open && (
        <ul className="step-list">
          {steps.map((s, i) => (
            <li key={i}>
              {s.type === "tool-call" ? (
                <>
                  <div className="step-line">
                    <Icon name={s.payload.tool === "command" ? "terminal" : "sparkle"} size={12} />
                    <code className="grow">{s.payload.title}</code>
                    <StepStatus status={s.payload.status} exitCode={s.payload.exitCode} />
                  </div>
                  {s.payload.output && <pre className="output">{s.payload.output}</pre>}
                </>
              ) : (
                s.payload.files.map((f) => (
                  <div key={f.path} className="step-line">
                    <Icon name="file" size={12} />
                    <code className="grow">{f.path}</code>
                    <span className="mono small">
                      <span className="add">+{f.added}</span> <span className="del">−{f.removed}</span>
                    </span>
                    {s.payload.status !== "completed" && <StepStatus status={s.payload.status} exitCode={null} />}
                  </div>
                ))
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function StepStatus({ status, exitCode }: { status: string; exitCode: number | null }) {
  if (status === "completed") return <span className="muted small mono">{exitCode === null ? "done" : `exit ${exitCode}`}</span>;
  return <span className={status === "failed" ? "pill pill-err" : "pill"}>{status}</span>;
}

function ApprovalCard({ thread, event: e, elsewhere }: { thread: Thread; event: Ev<"approval-request">; elsewhere: boolean }) {
  const [always, setAlways] = useState(false);
  const command = e.payload.kind === "command";
  const answer = (decision: "allow" | "allow-always" | "deny") =>
    send({ type: "respondApproval", id: thread.id, requestId: e.payload.requestId, decision });
  return (
    <section
      className="approval"
      aria-label="Approval needed"
      onKeyDown={(ev) => {
        if (!elsewhere && ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) answer(always ? "allow-always" : "allow");
      }}
    >
      <div className="approval-title">
        <Icon name="shield" />
        {command ? "Run this command?" : "Allow this edit?"}
        {command && <span className="muted small">in worktree</span>}
      </div>
      <code className="approval-cmd">{e.payload.title}</code>
      {e.payload.reason && (
        <p className="small">
          <span className="muted">Why: </span>
          {e.payload.reason}
        </p>
      )}
      {elsewhere ? (
        <p className="small muted">Waiting for an answer in the other VS Code window running this thread.</p>
      ) : (
        <ApprovalButtons command={command} always={always} setAlways={setAlways} answer={answer} />
      )}
    </section>
  );
}

function ApprovalButtons({
  command,
  always,
  setAlways,
  answer,
}: {
  command: boolean;
  always: boolean;
  setAlways: (v: boolean) => void;
  answer: (decision: "allow" | "allow-always" | "deny") => void;
}) {
  const allow = useRef<HTMLButtonElement>(null);
  // Ready for the keyboard, but never taken from a field being typed in: a keystroke meant
  // for the composer must not land on Allow.
  useEffect(() => {
    const active = document.activeElement;
    if (!active || active === document.body) allow.current?.focus();
  }, []);
  return (
    <>
      {command && (
        <label className="check small">
          <input type="checkbox" checked={always} onChange={(ev) => setAlways(ev.target.checked)} />
          Allow commands like this until the agent restarts
        </label>
      )}
      <div className="row">
        <button type="button" className="btn" ref={allow} onClick={() => answer(always ? "allow-always" : "allow")}>
          <Icon name="check" />
          Allow
        </button>
        <button type="button" className="btn btn-secondary" onClick={() => answer("deny")}>
          <Icon name="close" size={12} />
          Deny
        </button>
        <span className="muted small">Ctrl/⌘ Enter allows</span>
      </div>
    </>
  );
}

function Decided({ event: e, decision }: { event: Ev<"approval-request">; decision: Ev<"approval-decision"> | undefined }) {
  const d = decision?.payload.decision;
  const text = d === "deny" ? "Denied" : d === "allow-always" ? "Allowed for the session" : d === "allow" ? "Allowed" : "Not answered";
  return (
    <div className="event">
      <span className={d === "deny" ? "event-dot dot-err" : "event-dot"} />
      <span className="grow">
        {text}: <code>{e.payload.title}</code>
      </span>
    </div>
  );
}

function TurnEnd({ event: e }: { event: Ev<"turn-complete"> }) {
  const label =
    e.payload.status === "completed" ? "Turn finished" : e.payload.status === "interrupted" ? "Stopped" : "Turn failed";
  return (
    <div className={`turn-end turn-${e.payload.status}`}>
      <span>
        {label}
        {e.payload.error ? `: ${e.payload.error}` : ""}
      </span>
      <time className="mono" dateTime={e.ts} title={new Date(e.ts).toLocaleString()}>
        {ago(e.ts)}
      </time>
    </div>
  );
}

function ErrorCard({ thread, event: e, agent, latest }: { thread: Thread; event: Ev<"error">; agent: string; latest: boolean }) {
  const canRestart = latest && thread.status !== "archived" && thread.status !== "running";
  return (
    <section className="stopped" aria-label={`${agent} reported a problem`}>
      <div className="approval-title">
        <Icon name="info" />
        {e.payload.message}
      </div>
      {e.payload.detail && <code className="approval-cmd">{e.payload.detail}</code>}
      {latest && (
        <div className="row">
          {canRestart && (
            <button type="button" className="btn btn-secondary" onClick={() => send({ type: "restartSession", id: thread.id })}>
              <Icon name="refresh" />
              Restart session
            </button>
          )}
          <button type="button" className="btn btn-ghost" onClick={() => send({ type: "openLogs" })}>
            <Icon name="file" />
            Open logs
          </button>
        </div>
      )}
    </section>
  );
}

function EventRow({ event: e, text }: { event: ThreadEvent; text: string }) {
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

function describe(e: ThreadEvent, agent: string): string | null {
  switch (e.type) {
    case "thread-created":
      return `Created on ${e.payload.branch ?? "a new branch"} from ${e.payload.baseBranch}, in its own worktree.`;
    case "thread-renamed":
      return `Renamed to “${e.payload.name}”.`;
    case "status-changed":
      return (
        { idle: "Back to idle.", paused: "Paused.", archived: "Archived.", running: null, "awaiting-approval": null } as const
      )[e.payload.status];
    case "worktree-removed":
      if (e.payload.discarded) return `Discarded: worktree removed${e.payload.branchDeleted ? " and branch deleted" : ""}.`;
      return `Worktree removed${e.payload.reason === "merged" ? " after the merge" : ""}; ${
        e.payload.branchDeleted ? "the branch was deleted too." : "the branch is kept."
      }`;
    case "worktree-kept":
      return e.payload.reason;
    case "worktree-restored":
      return "Worktree recreated from the branch.";
    case "session-started":
      return e.payload.resumed ? `${agent} picked up its earlier session.` : `${agent} started a new session.`;
    case "merged":
      return `Merged into ${e.payload.into} as ${e.payload.commit.slice(0, 7)} (${e.payload.strategy === "squash" ? "squash" : "merge commit"}, ${count(e.payload.files, "file")}).`;
    default:
      return null;
  }
}
