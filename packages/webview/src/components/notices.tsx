import { type ReactNode, type Ref, useRef } from "react";
import { type AgentStatus, type AppState } from "@agent-coordinator/core";
import { send } from "../host";
import { useStore } from "../store";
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

/** Codex is missing, signed out or broken: what to run, and a way to look again. */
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

/** Shown wherever a thread could be started, for as long as there is nothing to start from. */
export function CommitFirst() {
  return (
    <Notice
      actions={
        <button type="button" className="btn btn-secondary" onClick={() => send({ type: "openSourceControl" })}>
          Open Source Control
        </button>
      }
    >
      Threads start from a commit, and this repository has none yet.
    </Notice>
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
