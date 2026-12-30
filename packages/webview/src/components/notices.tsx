import { Fragment, type ReactNode, type Ref, useEffect, useRef } from "react";
import { type AgentStatus, type AppState, hasCopy, hasSetup, type Setup } from "@agent-coordinator/core";
import { send } from "../host";
import { useStore } from "../store";
import { focusComposer } from "./Composer";
import { unwrapped } from "./command";
import { Icon } from "./Icon";
import { Ring } from "./Ring";
import { usePending } from "./usePending";

/** A short message about the page it sits on, and what to do about it. */
export function Notice({ children, actions }: { children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="card">
      <div className="card-head">
        <Icon name="alert" />
        <p className="grow">{children}</p>
      </div>
      {actions && <div className="row">{actions}</div>}
    </section>
  );
}

/** Something went wrong: what, and what can be done about it. */
export function Problem({ title, children, ref }: { title: string; children: ReactNode; ref?: Ref<HTMLElement> }) {
  return (
    <section className="card" aria-label="Problem" ref={ref} tabIndex={-1}>
      <div className="card-head problem">
        <Icon name="alert" />
        <strong className="grow">{title}</strong>
      </div>
      {children}
    </section>
  );
}

/** Codex is missing, too old, signed out or broken: what to run, and a way to look again. */
export function AgentNotice({ agent }: { agent: AgentStatus }) {
  const scannedAt = useStore((s) => s.app?.agentsScannedAt);
  const [checking, check] = usePending(scannedAt);
  return (
    <Notice
      actions={
        <button
          type="button"
          className="btn btn-secondary"
          disabled={checking}
          onClick={() => {
            check();
            send({ type: "rescanAgents" });
          }}
        >
          {checking ? "Checking…" : "Check again"}
        </button>
      }
    >
      {agent.message ?? "Codex is not ready."}{" "}
      {agent.fix && (
        <>
          Run <code>{agent.fix}</code> in a terminal.
        </>
      )}
    </Notice>
  );
}

const FIXES = {
  "open-folder": { label: "Open Folder", type: "openFolder" },
  "init-repository": { label: "Initialize Repository", type: "initRepository" },
} as const;

/** Shown instead of a page that needs git: the host's reason, and the way out. */
export function NoRepo({ app }: { app: AppState }) {
  const fix = !app.repo.ok && app.repo.fix && FIXES[app.repo.fix];
  return (
    <section className="pad stack">
      <h1 className="title">{app.project ? "Git is needed here" : "Open a project to start"}</h1>
      <p className="muted">{app.repo.ok ? "No project is open." : app.repo.reason}</p>
      {fix && (
        <div className="row">
          <button type="button" className="btn" onClick={() => send({ type: fix.type })}>
            {fix.label}
          </button>
        </div>
      )}
    </section>
  );
}

/** The repository has no commit yet. The host sees the first one by itself, wherever it is made. */
export const noCommit = (app: AppState): boolean => app.repo.ok && app.repo.empty;

/** Shown wherever a task could be started, for as long as there is nothing to start from. */
export function CommitFirst() {
  return (
    <Notice
      actions={
        <button type="button" className="btn btn-secondary" onClick={() => send({ type: "openSourceControl" })}>
          Open Source Control
        </button>
      }
    >
      Tasks start from a commit, and this repository has none yet.
    </Notice>
  );
}

/**
 * Offers the suggested setup until the first task that gets its own copy, or until the user has
 * answered, here or on the Settings page. What they accept is what this shows.
 */
export function OfferSetup() {
  const root = useStore((s) => s.app?.project?.root);
  const first = useStore((s) => !!s.app?.project?.worktrees && !s.app.threads.some(hasCopy));
  const now = useStore((s) => s.setup);
  const [answering, answer] = usePending(now);
  useEffect(() => {
    if (first) send({ type: "loadSetup" });
  }, [root, first]);
  if (!first || !now || now.answered || !hasSetup(now.suggested)) return null;
  const { command, files } = now.suggested;
  // Room for the message box has to stay, in a project with many of them.
  const shown = files.length > 4 ? 3 : files.length;
  const reply = (setup: Partial<Setup>, text: string) => {
    answer();
    useStore.getState().act({ type: "saveSetup", setup }, { text });
    focusComposer();
  };
  return (
    <section className="card offer" aria-label="Worktree setup">
      <strong>Set up each new task?</strong>
      <p>
        <span className="why">Tasks change code in a fresh copy, which has only what is in git. </span>This first{" "}
        {files.length > 0 && (
          <span title={files.join(", ")}>
            copies in{" "}
            {files.slice(0, shown).map((file, i) => (
              <Fragment key={file}>
                {i > 0 && ", "}
                <code>{file}</code>
              </Fragment>
            ))}
            {shown < files.length && ` and ${files.length - shown} more files`}
          </span>
        )}
        {command && files.length > 0 && ", then "}
        {command && (
          <>
            runs <code>{command}</code> there with your permissions
          </>
        )}
        .
      </p>
      <div className="row">
        <button type="button" className="btn btn-secondary" disabled={answering} onClick={() => reply(now.suggested, "New tasks get this setup. You can change it in Settings.")}>
          Use this setup
        </button>
        <button type="button" className="btn btn-quiet" disabled={answering} onClick={() => reply({}, "New tasks get no setup. You can add one in Settings.")}>
          No thanks
        </button>
      </div>
    </section>
  );
}

/** Tells a screen reader when work starts, needs an answer and ends. Streamed text itself stays quiet. */
export function Announce({ working, now, then }: { working: boolean; now: string; then: string }) {
  const worked = useRef(false);
  if (working) worked.current = true;
  return (
    <p className="sr-only" role="status">
      {working ? now : worked.current ? then : ""}
    </p>
  );
}

/** Stands in for everything a thread offers while it is being merged, because a merge cannot be called back. */
export function Merging() {
  return (
    <div>
      <Activity text="Merging…" />
      <p className="muted small">Commit hooks can make this take a while.</p>
    </div>
  );
}

/** What an agent is doing right now. */
export function Activity({ text }: { text: string }) {
  return (
    <div className="event activity">
      <Ring mark="running" />
      <span>{unwrapped(text)}</span>
    </div>
  );
}
