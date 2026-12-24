import { nameFromTask, slugify } from "@agent-coordinator/core";
import { MAX_MESSAGE } from "../components/Composer";
import { formatBytes } from "../components/format";
import { Icon } from "../components/Icon";
import { AgentNotice, NoRepo, Notice } from "../components/notices";
import { send } from "../host";
import { NAME_BOX, TASK_BOX, useStore } from "../store";

/** One question and one button. The name and the folder have good defaults and sit under Options. */
export function NewThread() {
  const app = useStore((s) => s.app)!;
  const task = useStore((s) => s.drafts[TASK_BOX] ?? "");
  const name = useStore((s) => s.drafts[NAME_BOX] ?? "");
  const creating = useStore((s) => s.sending[TASK_BOX] !== undefined);
  const setDraft = useStore((s) => s.setDraft);
  const submit = useStore((s) => s.submit);
  const go = useStore((s) => s.go);

  const folder = app.project?.worktrees;
  if (!app.repo.ok || !folder) return <NoRepo app={app} />;

  const codex = app.agents.find((a) => a.agent === "codex");
  const notReady = codex && codex.state !== "ready" ? codex : null;
  const u = app.worktreeUsage;
  const full = !!u && (u.count >= u.maxCount || (u.bytes !== null && u.bytes >= u.maxBytes));
  const ready = task.trim().length > 0 && !notReady && !full && !creating;
  const slug = slugify(name.trim() || nameFromTask(task) || "new-thread");
  const sep = folder.path.includes("\\") ? "\\" : "/";

  // The text stays here until the host opens the new thread, so a refused create loses nothing.
  const create = () => {
    if (!ready) return;
    submit(TASK_BOX, task.trim(), {
      type: "createThread",
      agent: "codex",
      task: task.trim(),
      ...(name.trim() && { name: name.trim() }),
    });
  };

  return (
    <form
      className="screen"
      onSubmit={(e) => {
        e.preventDefault();
        create();
      }}
    >
      <header className="page-head">
        <button type="button" className="icon-btn" aria-label="Back to threads" onClick={() => go({ at: "threads" })}>
          <Icon name="back" />
        </button>
        <h1 id="new-thread">New thread</h1>
      </header>
      <div className="scroll pad stack">
        <label className="field">
          <span className="ask">What should Codex do?</span>
          <textarea
            className="text-input task-input"
            data-autofocus=""
            rows={4}
            maxLength={MAX_MESSAGE}
            placeholder="Add a test that restarts the event log halfway through a write"
            value={task}
            onChange={(e) => setDraft(TASK_BOX, e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
              e.preventDefault();
              create();
            }}
          />
        </label>
        {notReady && <AgentNotice agent={notReady} />}
        {full && u && (
          <Notice>
            This project is at its limit of {u.maxCount} worktrees or {formatBytes(u.maxBytes)}. Make room to start another thread.
            <span className="row">
              <button type="button" className="btn btn-secondary" onClick={() => go({ at: "cleanup" })}>
                Clean up…
              </button>
              <button type="button" className="btn btn-ghost" onClick={() => send({ type: "openWorktreeSettings" })}>
                Raise the limit
              </button>
            </span>
          </Notice>
        )}
        <div className="row">
          <button type="submit" className="btn" disabled={!ready}>
            {creating ? "Starting…" : "Start thread"}
          </button>
        </div>
        <p className="muted small">
          Codex works in its own copy of the repo, on a new branch from <span className="mono">{app.repo.branch}</span>. It asks
          before running commands, and nothing merges without your click.
        </p>
        <details className="options">
          <summary>Options</summary>
          <label className="field">
            <span className="label">Name</span>
            <input
              className="text-input"
              maxLength={80}
              placeholder={nameFromTask(task) || "Taken from the task"}
              value={name}
              onChange={(e) => setDraft(NAME_BOX, e.target.value)}
            />
          </label>
          <div className="field">
            <span className="label">Folder</span>
            <span className="mono small wrap" title={`${folder.path}${sep}${slug}`}>
              {folder.label}
              {sep}
              {slug}
            </span>
            <button type="button" className="link" onClick={() => send({ type: "openWorktreeSettings" })}>
              Change where worktrees go
            </button>
          </div>
        </details>
      </div>
    </form>
  );
}
