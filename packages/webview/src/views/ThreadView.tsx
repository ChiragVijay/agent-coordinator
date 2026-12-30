import { useEffect, useMemo, useState } from "react";
import { agentLabel, type AgentStatus, count, hasTurnInProgress, notStarted, type Queued, setupWaits, type Thread, type Want } from "@agent-coordinator/core";
import { Composer, focusComposer } from "../components/Composer";
import { ContextRing } from "../components/ContextRing";
import { ModelPicker } from "../components/ModelPicker";
import { UserMessage } from "../components/Clamp";
import { Follow } from "../components/Follow";
import { formatBytes } from "../components/format";
import { Icon } from "../components/Icon";
import { Menu } from "../components/Menu";
import { AgentNotice, Announce, Merging, Notice, Problem } from "../components/notices";
import { PageHead } from "../components/PageHead";
import { RenameField } from "../components/RenameField";
import { taskMenu } from "../components/taskActions";
import { DiffCount } from "../components/ThreadRow";
import { goesOnAt, markOf, placeOf, restorable, settingUp, useNow, waiting, wants } from "../components/threads";
import { Paused, PlanDetails } from "../components/usage";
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

  const setup = !!thread && settingUp(now, thread);
  const inTurn = !!thread && hasTurnInProgress(thread);
  const starting = now.starting.includes(id);
  // What waits is not in the log until it is sent, and then it does not wait any more.
  const queued = thread?.queued;
  const waitsHere = thread && queued && (
    <Waiting
      thread={thread}
      queued={queued}
      until={inTurn ? agentLabel(thread.agent) : null}
      fixed={starting || elsewhere || merging || !!thread.merged || thread.status === "archived"}
    />
  );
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
              {!inTurn && waitsHere}
            </div>
            <Streaming id={id} status={thread.status} turn={reading.turn} />
            {inTurn && waitsHere}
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
            setup={setup}
            want={wants(now, thread)}
            goesOn={goesOnAt(now, thread)}
            waits={queued && !starting && !setupWaits(thread) && thread.status === "idle" ? waiting(now, thread) : null}
          />
        )
      )}
    </div>
  );
}

/** The message that waits, which can be taken back until the agent gets it. */
function Waiting({ thread: t, queued, until, fixed }: { thread: Thread; queued: Queued; until: string | null; fixed: boolean }) {
  const [taking, take] = usePending(queued.text);
  const coordinator = queued.by === "coordinator" ? "From the coordinator" : null;
  const waits = until && `Waits until ${until} is done`;
  return (
    <UserMessage text={queued.text} from={[coordinator, waits].filter(Boolean).join(" · ") || undefined}>
      {!fixed && (
        <button
          type="button"
          className="line-btn"
          disabled={taking}
          title="It is not sent, and its text goes into the message box"
          onClick={() => {
            take();
            send({ type: "takeBack", id: t.id });
            focusComposer();
          }}
        >
          <Icon name="undo" />
          Take back
        </button>
      )}
    </UserMessage>
  );
}

/** The changes so far with the one thing to do about them, then the message box. */
function Footer({
  thread: t,
  screen,
  agent,
  elsewhere,
  working,
  setup,
  want,
  goesOn,
  waits,
}: {
  thread: Thread;
  screen: Extract<Screen, { at: "thread" }>;
  agent: AgentStatus | undefined;
  elsewhere: boolean;
  working: boolean;
  /** Its copy is being set up. */
  setup: boolean;
  want: Want | null;
  /** When it goes on by itself, after the plan's limit stopped it. */
  goesOn: string | null;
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
  // A message that waits says all there is to say about when it goes on, and starts it.
  const queues = waits !== null;

  return (
    <footer className="foot">
      {(failed || (stats && !t.discarded && !notStarted(t))) && (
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
              <span className="grow muted">{want === "Can't start" ? `${waits}, and this task builds on it. Start it anyway, or archive it.` : `Queued. ${waits}.`}</span>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={starting || !!notReady}
                onClick={() => {
                  start();
                  send({ type: "startThread", id: t.id });
                }}
              >
                {want === "Can't start" ? "Start anyway" : "Start now"}
              </button>
            </div>
          )}
          {t.limited && !working && !elsewhere && !setupWaits(t) && !queues && (
            <Paused
              why={t.limited.why}
              until={t.limited.until}
              resumesAt={goesOn}
              blocked={!!notReady}
              onResume={() => send({ type: "resumeThread", id: t.id })}
              onAuto={(on) => send({ type: "setAutoResume", id: t.id, on })}
            />
          )}
          {setup && (
            <div className="row">
              <span className="grow muted">{label} starts once its copy is set up.</span>
              <ShowSetup id={t.id} />
            </div>
          )}
          {setupWaits(t) && !working && !elsewhere && <SetupNotice thread={t} blocked={!!notReady} />}
          {elsewhere && <Notice>Running in another VS Code window. Answer, stop or message it there.</Notice>}
          {notReady && !elsewhere && <AgentNotice agent={notReady} />}
          <Composer
            box={threadBox(t.id)}
            who={label}
            placeholder={`Message ${label}`}
            message={(text) => ({ type: "sendMessage", id: t.id, text })}
            working={working}
            onStop={elsewhere || !(hasTurnInProgress(t) || setup) ? undefined : () => send({ type: "interruptTurn", id: t.id })}
            blocked={!!notReady || elsewhere || setupWaits(t)}
          >
            <ContextRing usage={t.usage} fresh="A new task starts empty.">
              {agent?.account === "ChatGPT" && (
                <>
                  <dt>Plan</dt>
                  <dd>ChatGPT</dd>
                  <PlanDetails />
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

function ShowSetup({ id }: { id: string }) {
  return (
    <button type="button" className="btn btn-quiet" onClick={() => send({ type: "showSetup", id })}>
      Show output
    </button>
  );
}

/** Its copy is not set up, and only the user can say how to go on. */
function SetupNotice({ thread: t, blocked }: { thread: Thread; blocked: boolean }) {
  const [starting, start] = usePending(t.setup);
  const go = (setup: "confirmed" | "skip") => {
    start();
    send({ type: "startThread", id: t.id, setup });
  };
  const asks = t.setup === "asks";
  return (
    <Problem title={asks ? "Set up this copy?" : "Setup did not finish"}>
      <p>{t.note}</p>
      <div className="row">
        <button type="button" className="btn" disabled={starting || blocked} onClick={() => go("confirmed")}>
          {asks ? "Run setup" : "Try again"}
        </button>
        <button type="button" className="btn btn-secondary" disabled={starting || blocked} onClick={() => go("skip")}>
          Start anyway
        </button>
        {!asks && <ShowSetup id={t.id} />}
      </div>
    </Problem>
  );
}
