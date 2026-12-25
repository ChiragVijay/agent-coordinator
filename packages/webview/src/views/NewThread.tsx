import { nameFromTask, slugify } from "@agent-coordinator/core";
import { MAX_MESSAGE } from "../components/Composer";
import { formatBytes } from "../components/format";
import { Icon } from "../components/Icon";
import { AgentNotice, CommitFirst, noCommit, NoRepo, Notice } from "../components/notices";
import { ModelPicker } from "../components/ModelPicker";
import { PageHead } from "../components/PageHead";
import { send } from "../host";
import { NAME_BOX, TASK_BOX, useStore } from "../store";

/** One question and one button. The name and the folder have good defaults and sit under Options. */
export function NewThread() {
  const app = useStore((s) => s.app)!;
  const task = useStore((s) => s.drafts[TASK_BOX] ?? "");
  const name = useStore((s) => s.drafts[NAME_BOX] ?? "");
  const creating = useStore((s) => s.sending[TASK_BOX] !== undefined);
  const model = useStore((s) => s.newModel);
  const setDraft = useStore((s) => s.setDraft);
  const submit = useStore((s) => s.submit);
  const go = useStore((s) => s.go);

  const folder = app.project?.worktrees;
  if (!app.repo.ok || !folder) return <NoRepo app={app} />;

  const codex = app.agents.find((a) => a.agent === "codex");
  const notReady = codex && codex.state !== "ready" ? codex : null;
  const u = app.worktreeUsage;
  const full = !!u && (u.count >= u.maxCount || (u.bytes !== null && u.bytes >= u.maxBytes));
  const empty = noCommit(app);
  const ready = task.trim().length > 0 && !notReady && !empty && !creating;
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
      ...((model?.model || model?.effort) && { model }),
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
      <PageHead back="Back to threads" onBack={() => go({ at: "threads" })} title="New thread" />
      <div className="scroll pad stack">
        {empty && <CommitFirst />}
        <div className="field">
          <label htmlFor="task">
            <strong>What should Codex do?</strong>
          </label>
          <div className="composer down">
            <textarea
              id="task"
              className="task"
              data-autofocus=""
              rows={3}
              maxLength={MAX_MESSAGE}
              placeholder="Say what to build, fix or find out"
              value={task}
              onChange={(e) => setDraft(TASK_BOX, e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
                e.preventDefault();
                create();
              }}
            />
            <div className="composer-bar">
              <ModelPicker
                catalog={codex?.models}
                under={app.models.threads}
                value={model}
                onChange={(newModel) => useStore.setState({ newModel })}
              />
              <button type="submit" className="btn" disabled={!ready}>
                {creating ? "Starting…" : "Start thread"}
              </button>
            </div>
          </div>
        </div>
        {notReady && <AgentNotice agent={notReady} />}
        <p className="muted small">
          Codex works freely in its own copy of {app.repo.branch}, asks before going outside it, and never merges by itself.
        </p>
        {full && u && (
          <Notice
            actions={
              <>
                <button type="button" className="btn btn-secondary" onClick={() => go({ at: "cleanup" })}>
                  Clean up…
                </button>
                <button type="button" className="btn btn-quiet" onClick={() => send({ type: "openWorktreeSettings" })}>
                  Change the limit
                </button>
              </>
            }
          >
            This project is at its limit of {u.maxCount} copies or {formatBytes(u.maxBytes)}. You can go on, or make room first.
          </Notice>
        )}
        <details>
          <summary className="line-btn">
            <Icon name="chevron" />
            Options
          </summary>
          <div className="stack">
            <label className="field">
              <span className="label">Name</span>
              <input
                className="input"
                maxLength={80}
                placeholder={nameFromTask(task) || "Taken from the task"}
                value={name}
                onChange={(e) => setDraft(NAME_BOX, e.target.value)}
              />
            </label>
            <div className="field">
              <span className="label">Worktree</span>
              <span className="small wrap" title={`${folder.path}${sep}${slug}`}>
                {folder.label}
                {sep}
                {slug}
              </span>
              <button type="button" className="link small" onClick={() => send({ type: "openWorktreeSettings" })}>
                Change where worktrees go
              </button>
            </div>
            {codex?.models && (
              <button type="button" className="link small" onClick={() => send({ type: "openModelSettings" })}>
                Change the default model for threads
              </button>
            )}
          </div>
        </details>
      </div>
    </form>
  );
}
