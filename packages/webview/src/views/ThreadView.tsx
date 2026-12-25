import { useEffect, useRef, useState } from "react";
import { agentLabel, type AgentStatus, count, hasTurnInProgress, type Thread } from "@agent-coordinator/core";
import { Composer } from "../components/Composer";
import { ModelPicker } from "../components/ModelPicker";
import { Follow } from "../components/Follow";
import { formatBytes, formatTokens } from "../components/format";
import { Icon } from "../components/Icon";
import { Menu, type MenuItem, useDismiss } from "../components/Menu";
import { AgentNotice, Announce, Merging, Notice } from "../components/notices";
import { PageHead } from "../components/PageHead";
import { DiffCount } from "../components/ThreadRow";
import { markOf, useNow, type Want, wants } from "../components/threads";
import { usePending } from "../components/usePending";
import { send } from "../host";
import { back, type Screen } from "../screen";
import { threadBox, useStore } from "../store";
import { Streaming, Timeline } from "./Timeline";

export function ThreadView({ screen }: { screen: Extract<Screen, { at: "thread" | "review" }> }) {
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

  const label = thread ? agentLabel(thread.agent) : "";
  return (
    <div className="screen">
      <PageHead
        back={screen.from === "chat" ? "Back to the chat" : "Back to threads"}
        onBack={() => go(back(screen))}
        mark={thread && markOf(now, thread)}
        title={thread && renaming ? <RenameField thread={thread} onDone={() => setRenaming(false)} /> : (thread?.name ?? "")}
        sub={thread?.branch}
      >
        {thread && <Menu label="More actions" items={actions(thread, merging, () => setRenaming(true))} />}
      </PageHead>
      <Follow label="Thread history">
        {!thread || !log?.loaded ? (
          <p className="muted">Loading…</p>
        ) : (
          <>
            {log.skipped > 0 && (
              <p className="muted small">{count(log.skipped, "damaged line")} in this thread's log could not be read.</p>
            )}
            {/* A box of its own, so a streamed token does not lay out the whole history again. */}
            <div className="rows">
              <Timeline thread={thread} events={log.events} elsewhere={elsewhere} />
            </div>
            <Streaming id={id} status={thread.status} agent={label} />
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
        thread && <Footer thread={thread} screen={screen} agent={agent} elsewhere={elsewhere} working={working} want={wants(now, thread)} />
      )}
    </div>
  );
}

/** Everything that is not needed on every visit. */
function actions(t: Thread, merging: boolean, rename: () => void): MenuItem[] {
  const items: MenuItem[] = [{ label: "Rename", icon: "edit", run: rename }];
  if (t.worktreePath) {
    items.push(
      { label: "Open its copy in a new window", icon: "window", run: () => send({ type: "openWorktree", id: t.id, newWindow: true }) },
      { label: "Open a terminal here", icon: "terminal", run: () => send({ type: "openWorktree", id: t.id, newWindow: false }) },
    );
  }
  // What a merge does with the thread's copy is settled already.
  if (merging) return items;
  if (t.status !== "archived") items.push({ label: "Archive", icon: "archive", run: () => send({ type: "archiveThread", id: t.id }) });
  if (!t.discarded && (t.worktreePath || t.branch)) {
    items.push({ label: "Discard…", icon: "trash", danger: true, run: () => send({ type: "discardThread", id: t.id }) });
  }
  return items;
}

/** The changes so far with the one thing to do about them, then the message box. */
function Footer({
  thread: t,
  screen,
  agent,
  elsewhere,
  working,
  want,
}: {
  thread: Thread;
  screen: Extract<Screen, { at: "thread" | "review" }>;
  agent: AgentStatus | undefined;
  elsewhere: boolean;
  working: boolean;
  want: Want | null;
}) {
  const stats = useStore((s) => s.app?.stats[t.id]);
  const models = useStore((s) => s.app?.models.threads);
  const go = useStore((s) => s.go);
  const [restoring, restore] = usePending(t.status);
  const notReady = agent && agent.state !== "ready" ? agent : null;
  const label = agentLabel(t.agent);
  // A merge can delete the branch, and then there is nothing left to bring back.
  const restorable = !t.discarded && t.branch !== null;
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
            {!restorable
              ? `${t.discarded ? "Discarded" : "Cleaned up"}. Only its history is left.`
              : `Archived. Its ${t.worktreePath ? "copy" : "branch"} is kept.`}
          </span>
          {restorable && (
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
      ) : (
        <>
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
            <ModelPicker
              catalog={agent?.models}
              under={models}
              value={t.model}
              onChange={(m) => send({ type: "setThreadModel", id: t.id, model: m.model || m.effort ? m : null })}
            />
            {t.usage && <Usage thread={t} account={agent?.account ?? null} />}
          </Composer>
        </>
      )}
    </footer>
  );
}

/** From here on it is worth knowing how full a conversation is. */
const WELL_FILLED = 60;

/** How full the conversation is once that matters, in words, with the numbers behind it on request. */
function Usage({ thread: t, account }: { thread: Thread; account: string | null }) {
  const bytes = useStore((s) => s.app?.worktreeUsage?.perThread[t.id]);
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useDismiss(open, root, (refocus) => {
    setOpen(false);
    if (refocus) button.current?.focus();
  });
  const u = t.usage;
  if (!u?.contextWindow) return null;
  const label = agentLabel(t.agent);
  const percent = Math.min(100, Math.round((u.contextTokens / u.contextWindow) * 100));
  if (percent < WELL_FILLED) return null;
  return (
    <span className="menu-root" ref={root}>
      <button type="button" ref={button} className={percent >= 80 ? "line-btn warn" : "line-btn"} aria-expanded={open} onClick={() => setOpen(!open)}>
        Conversation {percent}% full
      </button>
      {open && (
        <div className="popover" role="region" aria-label="Usage">
          <p>
            This conversation fills {percent}% of what {label} can keep in mind. When it is full, {label} shortens the older parts to
            go on and can lose detail. A new thread starts fresh.
          </p>
          <dl>
            <dt>In mind now</dt>
            <dd>
              {formatTokens(u.contextTokens)} of {formatTokens(u.contextWindow)} tokens
            </dd>
            <dt>Used in total</dt>
            <dd>{formatTokens(u.total.total)} tokens</dd>
            {account === "ChatGPT" && (
              <>
                <dt>Paid by</dt>
                <dd>your ChatGPT plan</dd>
              </>
            )}
            {bytes !== undefined && (
              <>
                <dt>Its copy on disk</dt>
                <dd>{formatBytes(bytes)}</dd>
              </>
            )}
          </dl>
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
    ref.current?.focus();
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
        if (e.nativeEvent.isComposing || (e.key !== "Enter" && e.key !== "Escape")) return;
        const menu = ref.current?.closest("header")?.querySelector<HTMLElement>("[aria-haspopup]");
        finish(e.key === "Enter");
        // The field goes away, so the keyboard goes back to the menu it was opened from.
        menu?.focus();
      }}
    />
  );
}
