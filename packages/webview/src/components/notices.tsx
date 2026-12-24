import { type ReactNode, useRef } from "react";
import { type AgentStatus, type AppState } from "@agent-coordinator/core";
import { send } from "../host";
import { useStore } from "../store";
import { unwrapped } from "./command";
import { Icon, type IconName } from "./Icon";
import { usePending } from "./usePending";

/** A short message about the page it sits on, with what to do about it. */
export function Notice({ icon = "info", children }: { icon?: IconName; children: ReactNode }) {
  return (
    <div className="notice">
      <Icon name={icon} />
      <div className="grow">{children}</div>
    </div>
  );
}

/** Codex is missing, signed out or broken: what to run, and a way to look again. */
export function AgentNotice({ agent }: { agent: AgentStatus }) {
  const scannedAt = useStore((s) => s.app?.agentsScannedAt);
  const [checking, check] = usePending(scannedAt);
  return (
    <Notice>
      {agent.message ?? "Codex is not ready."}{" "}
      {agent.fix && (
        <>
          Run <code>{agent.fix}</code> in a terminal, then check again.{" "}
        </>
      )}
      <button
        type="button"
        className="link"
        disabled={checking}
        onClick={() => {
          check();
          send({ type: "rescanAgents" });
        }}
      >
        {checking ? "Checking…" : "Check again"}
      </button>
    </Notice>
  );
}

/** Shown instead of a page that needs git, with the host's reason. */
export function NoRepo({ app }: { app: AppState }) {
  return (
    <section className="empty">
      <h1>{app.project ? "Git is needed here" : "Open a project to start"}</h1>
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
    <div className="activity">
      <span className="spinner" aria-hidden="true" />
      <span>{unwrapped(text)}</span>
    </div>
  );
}
