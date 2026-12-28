import { hasCopy, type Place } from "@agent-coordinator/core";
import { MAX_MESSAGE } from "../components/Composer";
import { AgentNotice, CommitFirst, noCommit, NoRepo, OfferSetup } from "../components/notices";
import { ModelPicker } from "../components/ModelPicker";
import { PageHead } from "../components/PageHead";
import { type Option, Pick } from "../components/Pick";
import { back, backLabel, type Screen } from "../screen";
import { TASK_BOX, useStore } from "../store";

const PLACES: Option<Place>[] = [
  { value: "auto", label: "Auto", hint: "A worktree if it changes code" },
  { value: "worktree", label: "Own worktree", hint: "Review and merge when done" },
  { value: "folder", label: "My folder", hint: "Edits your files directly" },
  { value: "read-only", label: "Read-only", hint: "Looks, but changes nothing" },
];

/** What to expect, under the box. */
const ABOUT: Record<Place, (branch: string) => string> = {
  auto: (branch) => `Codex works in its own copy of ${branch}, and asks before going outside it. You review and merge what it changes.`,
  worktree: (branch) => `Codex works in its own copy of ${branch}, and asks before going outside it. You review and merge what it changes.`,
  folder: () => "Codex edits the files in your folder, so there is nothing to merge afterwards. One task at a time can do this.",
  "read-only": () => "Codex reads your folder and reports back. It cannot change anything.",
};

/** One question and one button. The place and the model have good defaults and sit in the box. */
export function NewThread({ screen }: { screen: Screen }) {
  const app = useStore((s) => s.app)!;
  const task = useStore((s) => s.drafts[TASK_BOX] ?? "");
  const creating = useStore((s) => s.sending[TASK_BOX] !== undefined);
  const model = useStore((s) => s.newModel);
  const place = useStore((s) => s.newPlace);
  const setDraft = useStore((s) => s.setDraft);
  const submit = useStore((s) => s.submit);
  const go = useStore((s) => s.go);

  if (!app.repo.ok) return <NoRepo app={app} />;

  const codex = app.agents.find((a) => a.agent === "codex");
  const notReady = codex && codex.state !== "ready" ? codex : null;
  const empty = noCommit(app);
  const ready = task.trim().length > 0 && !notReady && !empty && !creating;

  // The text stays here until the host opens the new thread, so a refused create loses nothing.
  const create = () => {
    if (!ready) return;
    submit(TASK_BOX, task.trim(), {
      type: "createThread",
      agent: "codex",
      task: task.trim(),
      place,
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
      <PageHead back={backLabel(screen)} onBack={() => go(back(screen))} title="New task" />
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
              <span className="grow left">
                <Pick label="Where it works" icon="branch" options={PLACES} value={place} onPick={(newPlace) => useStore.setState({ newPlace })} />
              </span>
              <ModelPicker
                catalog={codex?.models}
                under={app.settings.taskModel}
                value={model}
                onChange={(newModel) => useStore.setState({ newModel })}
              />
              <button type="submit" className="btn" disabled={!ready}>
                {creating ? "Starting…" : "Start"}
              </button>
            </div>
          </div>
        </div>
        {notReady && <AgentNotice agent={notReady} />}
        <p className="muted small">{ABOUT[place](app.repo.branch)}</p>
        {!empty && !notReady && hasCopy({ place }) && <OfferSetup />}
      </div>
    </form>
  );
}
