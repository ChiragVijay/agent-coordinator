import { useEffect, useMemo, useState } from "react";
import { agentLabel, type AgentStatus, count, hasTurnInProgress, type Thread } from "@agent-coordinator/core";
import { Composer } from "../components/Composer";
import { ContextRing } from "../components/ContextRing";
import { ModelPicker } from "../components/ModelPicker";
import { UserMessage } from "../components/Clamp";
import { Follow } from "../components/Follow";
import { formatBytes } from "../components/format";
import { Icon } from "../components/Icon";
import { Menu } from "../components/Menu";
import { AgentNotice, Announce, Merging, Notice } from "../components/notices";
import { PageHead } from "../components/PageHead";
import { RenameField } from "../components/RenameField";
import { taskMenu } from "../components/taskActions";
import { DiffCount } from "../components/ThreadRow";
import { markOf, placeOf, restorable, useNow, waiting, type Want, wants } from "../components/threads";
import { usePending } from "../components/usePending";
import { send } from "../host";
import { back, backLabel, type Screen } from "../screen";
import { threadBox, useStore } from "../store";
import { read, Streaming, Timeline } from "./Timeline";

export function ThreadView({ screen }: { screen: Extract<Screen, { at: "thread" }> }) {
  const { id } = screen;
  const thread = useStore((s) => s.app?.threads.find((t) => t.id === id));
  const now = useNow();
  const project = useStore((s) => s.app?.project?.root);
  const log = useStore((s) => s.events[id]);
  const agent = useStore((s) => s.app?.agents.find((a) => a.agent === thread?.agent));
  const elsewhere = now.app.elsewhere.includes(id);
  const merging = now.app.merging.includes(id);
  // An agent that is still starting is at work too: a message has to wait.
  const working = !!thread && (hasTurnInProgress(thread) || now.starting.includes(id));
  const loadEvents = useStore((s) => s.loadEvents);
  const go = useStore((s) => s.go);
  const [renaming, setRenaming] = useState(false);
  useEffect(() => {
    loadEvents(id);
  }, [id, project, loadEvents]);

  const events = log?.events;
  const reading = useMemo(() => read(events ?? []), [events]);
  const endRename = (byKey: boolean) => {
    setRenaming(false);
    // The field goes away, so the keyboard goes back to the menu it was opened from.
    if (byKey) document.querySelector<HTMLElement>(".page-head [aria-haspopup]")?.focus();
  };

  // Until it starts, the message is not in the log.
  const queued = working ? null : thread?.queued;
  const label = thread ? agentLabel(thread.agent) : "";
  return (
    <div className="screen">
      <PageHead
        back={backLabel(screen)}
        onBack={() => go(back(screen))}
        mark={thread && markOf(now, thread)}
        title={thread && renaming ? <RenameField thread={thread} onDone={endRename} /> : (thread?.name ?? "")}
        sub={thread && (thread.branch ?? placeOf(thread))}
      >
        {thread && <Menu label="More actions" items={taskMenu(now, thread, { rename: () => setRenaming(true) })} />}
      </PageHead>
      <Follow label="Task history" asked={log?.events.filter((e) => e.type === "user-message").length}>
        {!thread || !log?.loaded ? (
          <p className="muted">Loading…</p>
        ) : (
          <>
            {log.skipped > 0 && (
              <p className="muted small">{count(log.skipped, "damaged line")} in this task's log could not be read.</p>
            )}
            {/* A box of its own, so a streamed token does not lay out the whole history again. */}
            <div className="rows">
              <Timeline thread={thread} reading={reading} elsewhere={elsewhere} />
              {queued && <UserMessage text={queued.text} from={queued.by === "coordinator" ? "From the coordinator" : undefined} />}
            </div>
            <Streaming id={id} status={thread.status} turn={reading.turn} />
          </>
        )}
      </Follow>
      {thread && (
        <Announce
          working={working}
          now={thread.status === "awaiting-approval" ? `${label} needs your approval.` : `${label} is working.`}
          then={`${label} has stopped.`}
        />
      )}
      {merging ? (
        <footer className="foot">
          <Merging />
        </footer>
      ) : (
        thread && (
          <Footer
            thread={thread}
            screen={screen}
            agent={agent}
            elsewhere={elsewhere}
            working={working}
            want={wants(now, thread)}
            waits={queued && thread.status === "idle" ? waiting(now, thread) : null}
          />
        )
      )}
    </div>
  );
}

/** The changes so far with the one thing to do about them, then the message box. */
function Footer({
  thread: t,
  screen,
  agent,
  elsewhere,
  working,
  want,
  waits,
}: {
  thread: Thread;
  screen: Extract<Screen, { at: "thread" }>;
  agent: AgentStatus | undefined;
  elsewhere: boolean;
  working: boolean;
  want: Want | null;
  /** What its first or next message waits for. */
  waits: string | null;
}) {
  const stats = useStore((s) => s.app?.stats[t.id]);
  const models = useStore((s) => s.app?.settings.taskModel);
  const bytes = useStore((s) => s.app?.worktreeUsage?.perThread[t.id]);
  const go = useStore((s) => s.go);
  const [restoring, restore] = usePending(t.status);
  const [starting, start] = usePending(t.queued);
  const notReady = agent && agent.state !== "ready" ? agent : null;
  const label = agentLabel(t.agent);
  // The page with the changes says what stood in the way, and what to do about it.
  const failed = want === "Merge failed";
  // With a message in the box, sending it comes next.
  const writing = useStore((s) => !!s.drafts[threadBox(t.id)]?.trim());

  return (
    <footer className="foot">
      {(failed || (stats && !t.discarded)) && (
        <div className="row">
          {failed ? (
            <span className="grow card-head problem">
              <Icon name="alert" />
              Merge failed
            </span>
          ) : (
            stats && (
              <span className="grow">
                {count(stats.files, "file")} <DiffCount {...stats} />
              </span>
            )
          )}
          <button
            type="button"
            className={(failed || want === "Ready to review") && !writing ? "btn" : "btn btn-secondary"}
            onClick={() => go({ ...screen, at: "review" })}
          >
            {failed ? "See why" : t.merged || t.status === "archived" || working ? "See changes" : "Review and merge"}
          </button>
        </div>
      )}
      {t.status === "archived" ? (
        <div className="row">
          <span className="grow muted">
            {!restorable(t)
              ? `${t.discarded ? "Discarded" : "Cleaned up"}. Only its history is left.`
              : t.branch
                ? `Archived. Its ${t.worktreePath ? "copy" : "branch"} is kept.`
                : "Archived."}
          </span>
          {restorable(t) && (
            <button
              type="button"
              className="btn btn-secondary"
              disabled={restoring}
              onClick={() => {
                restore();
                send({ type: "restoreThread", id: t.id });
              }}
            >
              {restoring ? "Restoring…" : "Restore"}
            </button>
          )}
        </div>
      ) : t.merged ? (
        <div className="row">
          <span className="grow muted">This task has been merged.</span>
          <button type="button" className="btn" onClick={() => go({ at: "new-thread", from: screen })}>
            New task
          </button>
        </div>
      ) : (
        <>
          {waits && (
            <div className="row">
              <span className="grow muted">Queued. {waits}.</span>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={starting || !!notReady}
                onClick={() => {
                  start();
                  send({ type: "startThread", id: t.id });
                }}
              >
                Start now
              </button>
            </div>
          )}
          {elsewhere && <Notice>Running in another VS Code window. Answer, stop or message it there.</Notice>}
          {notReady && !elsewhere && <AgentNotice agent={notReady} />}
          <Composer
            box={threadBox(t.id)}
            who={label}
            placeholder={`Message ${label}`}
            message={(text) => ({ type: "sendMessage", id: t.id, text })}
            working={working}
            onStop={elsewhere || !hasTurnInProgress(t) ? undefined : () => send({ type: "interruptTurn", id: t.id })}
            blocked={!!notReady || elsewhere}
          >
            <ContextRing usage={t.usage} fresh="A new task starts empty.">
              {agent?.account === "ChatGPT" && (
                <>
                  <dt>Plan</dt>
                  <dd>ChatGPT</dd>
                </>
              )}
              {bytes !== undefined && (
                <>
                  <dt>Disk</dt>
                  <dd>{formatBytes(bytes)}</dd>
                </>
              )}
            </ContextRing>
            <ModelPicker
              catalog={agent?.models}
              under={models}
              value={t.model}
              onChange={(m) => send({ type: "setThreadModel", id: t.id, model: m.model || m.effort ? m : null })}
            />
          </Composer>
        </>
      )}
    </footer>
  );
}
