import { type ReactNode, useRef } from "react";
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
export function Problem({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="card" aria-label="Problem">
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

/** Shown instead of a page that needs git, with the host's reason. */
export function NoRepo({ app }: { app: AppState }) {
  return (
    <section className="pad stack">
      <h1 className="title">{app.project ? "Git is needed here" : "Open a project to start"}</h1>
      <p className="muted">{app.repo.ok ? "No project is open." : app.repo.reason}</p>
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

/** What an agent is doing right now. */
export function Activity({ text }: { text: string }) {
  return (
    <div className="event activity">
      <Ring mark="running" />
      <span>{unwrapped(text)}</span>
    </div>
  );
}
