import { useState } from "react";
import { KNOWN_AGENTS, slugify, type AgentId } from "@agent-coordinator/core";
import { Icon } from "../components/Icon";
import { send } from "../host";
import { useStore } from "../store";

export function NewThread() {
  const app = useStore((s) => s.app)!;
  const busy = useStore((s) => s.busy);
  const go = useStore((s) => s.go);
  const [name, setName] = useState("");
  const [agent, setAgent] = useState<AgentId>("codex");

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
  const valid = name.trim().length > 0;

  const create = () => {
    if (!valid || busy) return;
    send({ type: "createThread", name: name.trim(), agent });
    go({ newThread: false });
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
          {KNOWN_AGENTS.map((a) => (
            <label key={a.id} className="choice" data-selected={agent === a.id}>
              <input type="radio" name="agent" value={a.id} checked={agent === a.id} onChange={() => setAgent(a.id)} />
              <span className="choice-title">{a.label}</span>
              <span className="choice-sub mono">{a.detail}</span>
            </label>
          ))}
        </div>
        <span className="field-help">Running agents arrives in the next update; the thread remembers your pick.</span>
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

      <div className="row">
        <button type="submit" className="btn" disabled={!valid || !!busy}>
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
