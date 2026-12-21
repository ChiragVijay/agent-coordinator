import { useState } from "react";
import { type AgentStatus, KNOWN_AGENTS, slugify, type AgentId } from "@agent-coordinator/core";
import { formatBytes } from "../components/format";
import { Icon } from "../components/Icon";
import { agoPhrase } from "../components/time";
import { send } from "../host";
import { useStore } from "../store";

export function NewThread() {
  const app = useStore((s) => s.app)!;
  const busy = useStore((s) => s.busy);
  const go = useStore((s) => s.go);
  const openCleanup = useStore((s) => s.openCleanup);
  const [name, setName] = useState("");
  const [agent, setAgent] = useState<AgentId>("codex");
  // Set on submit to the error count at that moment; a new error means the create was refused.
  const errorSeq = useStore((s) => s.errorSeq);
  const [sentAt, setSentAt] = useState<number | null>(null);
  const creating = sentAt === errorSeq;
  const status = (id: AgentId) => app.agents.find((a) => a.agent === id);

  const folder = app.project?.worktrees;
  if (!app.repo.ok || !folder) {
    return (
      <section className="empty pad">
        <h2>Threads need a git repository</h2>
        <p className="muted">{app.repo.ok ? "No project is open." : app.repo.reason}</p>
      </section>
    );
  }

  const slug = slugify(name || "new-thread");
  const sep = folder.path.includes("\\") ? "\\" : "/";
  const u = app.worktreeUsage;
  const atLimit = !!u && (u.count >= u.maxCount || (u.bytes !== null && u.bytes >= u.maxBytes));
  const agentReady = status(agent)?.state === "ready";
  const valid = name.trim().length > 0 && agentReady && !atLimit;

  // The form stays until the host opens the new thread, so a refused create keeps what was typed.
  const create = () => {
    if (!valid || busy || creating) return;
    setSentAt(errorSeq);
    send({ type: "createThread", name: name.trim(), agent });
  };

  return (
    <form
      className="form pad"
      onSubmit={(e) => {
        e.preventDefault();
        create();
      }}
    >
      <header className="form-head">
        <button type="button" className="icon-btn" aria-label="Back" onClick={() => go({ newThread: false })}>
          <Icon name="back" />
        </button>
        <h1>New thread</h1>
      </header>

      <label className="field">
        <span className="field-label">NAME</span>
        <input
          className="text-input"
          autoFocus
          maxLength={80}
          placeholder="Memory edit history"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </label>

      <fieldset className="field">
        <legend className="field-label">AGENT</legend>
        <div className="choice-grid">
          {KNOWN_AGENTS.map((a) => {
            const st = status(a.id);
            const ready = st?.state === "ready";
            return (
              <label key={a.id} className="choice" data-selected={agent === a.id} data-disabled={!ready}>
                <input
                  type="radio"
                  name="agent"
                  value={a.id}
                  checked={agent === a.id}
                  disabled={!ready}
                  onChange={() => setAgent(a.id)}
                />
                <span className="choice-title">
                  <span className={`dot ${ready ? "dot-ok" : st?.state === "coming-later" ? "" : "dot-warn"}`} />
                  {a.label}
                </span>
                <span className="choice-sub">{agentLine(st)}</span>
              </label>
            );
          })}
        </div>
        {status(agent) && !agentReady && <AgentFix status={status(agent)!} />}
        <span className="field-help">
          {app.agentsScannedAt ? `Looked for agents ${agoPhrase(app.agentsScannedAt)}. ` : "Looking for agents… "}
          <button type="button" className="link" onClick={() => send({ type: "rescanAgents" })}>
            Rescan
          </button>
        </span>
      </fieldset>

      <fieldset className="field">
        <legend className="field-label">WORK IN</legend>
        <label className="choice wide" data-selected="true">
          <input type="radio" name="workIn" checked readOnly />
          <span className="choice-title">
            <Icon name="branch" size={12} />
            New worktree
          </span>
          <span className="choice-sub mono" title={`${folder.path}${sep}${slug}`}>
            {folder.label}
            {sep}
            <span className="path-leaf">{slug}</span>
          </span>
          <span className="choice-sub">
            Branch <span className="mono">ac/{slug}</span> from <span className="mono">{app.repo.branch}</span>
          </span>
        </label>
        <label className="choice wide" data-disabled="true">
          <input type="radio" name="workIn" disabled />
          <span className="choice-title">
            <Icon name="folder" size={12} />
            Shared folder
          </span>
          <span className="choice-sub">Edits the open workspace directly. Coming later.</span>
        </label>
        <button type="button" className="link" onClick={() => send({ type: "openWorktreeSettings" })}>
          Change where worktrees go
        </button>
      </fieldset>

      {atLimit && u && (
        <div className="notice">
          <Icon name="info" />
          <span className="grow">
            This project is at its worktree limit ({u.count} of {u.maxCount}, {formatBytes(u.bytes)} of {formatBytes(u.maxBytes)}).
            New threads wait until you clean up or raise the limit; running threads keep going.
            <span className="row">
              <button type="button" className="btn btn-secondary" onClick={openCleanup}>
                Clean up…
              </button>
              <button type="button" className="btn btn-ghost" onClick={() => send({ type: "openWorktreeSettings" })}>
                Raise limit
              </button>
            </span>
          </span>
        </div>
      )}

      <div className="row">
        <button type="submit" className="btn" disabled={!valid || !!busy || creating}>
          <Icon name="plus" />
          Create thread
        </button>
        <button type="button" className="btn btn-ghost" onClick={() => go({ newThread: false })}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function agentLine(st: AgentStatus | undefined): string {
  if (!st) return "Looking…";
  switch (st.state) {
    case "ready":
      return [st.version && `v${st.version}`, st.account && `signed in with ${st.account}`].filter(Boolean).join(" · ") || "Ready";
    case "signed-out":
      return "Not signed in";
    case "not-found":
      return "Not found";
    case "coming-later":
      return "Coming in a later update";
    default:
      return "Didn't start";
  }
}

function AgentFix({ status: st }: { status: AgentStatus }) {
  if (st.state === "coming-later") return null;
  return (
    <div className="notice">
      <Icon name="info" />
      <span className="grow">
        {st.message}
        {st.fix && (
          <>
            {" "}
            Run <code>{st.fix}</code> in a terminal, then rescan.
          </>
        )}
      </span>
    </div>
  );
}
