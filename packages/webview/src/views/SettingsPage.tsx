import { type ReactNode, useEffect, useId, useState } from "react";
import { hasSetup, MAX_LIMIT, type Setup, type StorageMode, type Theme } from "@agent-coordinator/core";
import { Icon } from "../components/Icon";
import { ModelPicker } from "../components/ModelPicker";
import { PageHead } from "../components/PageHead";
import { type Option, Pick } from "../components/Pick";
import { UsageRow, usePlan } from "../components/usage";
import { usePending } from "../components/usePending";
import { send } from "../host";
import { back, backLabel, type Screen } from "../screen";
import { useStore } from "../store";

const KEPT: Option<StorageMode>[] = [
  { value: "extension", label: "On this computer", hint: "Only you can see it" },
  { value: "repo", label: "In the repo", hint: "You can commit and share it" },
];

const LOOKS: Option<Theme>[] = [
  { value: "auto", label: "Auto" },
  { value: "light", label: "Light" },
  { value: "paper", label: "Paper" },
  { value: "dark", label: "Dark" },
  { value: "midnight", label: "Midnight" },
  { value: "nord", label: "Nord" },
  { value: "dracula", label: "Dracula" },
  { value: "catppuccin", label: "Catppuccin" },
  { value: "solarized", label: "Solarized" },
].map((o) => ({ ...o, value: o.value as Theme, sample: <Look of={o.value} /> }));

/** A theme in small: its page, its text and the colors that stand out on it. */
function Look({ of }: { of: string }) {
  return (
    <span className="look" data-look={of} aria-hidden="true">
      <i />
      <i />
      <i />
    </span>
  );
}

/** Everything there is to set, on one page. Each change is saved as it is made, in VS Code's own settings. */
export function SettingsPage({ screen }: { screen: Screen }) {
  const app = useStore((s) => s.app)!;
  const save = useStore((s) => s.saveSettings);
  const go = useStore((s) => s.go);
  const { settings: s, project } = app;
  const models = app.agents.find((a) => a.agent === "codex")?.models;
  return (
    <div className="screen">
      <PageHead back={backLabel(screen)} onBack={() => go(back(screen))} title="Settings" />
      <div className="scroll pad settings">
        <Group name="Appearance">
          <Row name="Theme" hint="Auto follows VS Code">
            <Pick label="Theme" tiles options={LOOKS} value={s.theme} onPick={(theme) => save({ theme })} />
          </Row>
        </Group>
        <Group name="Coordinator">
          {models && (
            <Row name="Model">
              <ModelPicker catalog={models} value={s.coordinatorModel} onChange={(coordinatorModel) => save({ coordinatorModel })} />
            </Row>
          )}
          <Switch name="Start tasks by itself" hint="Off: it asks you first" on={s.startTasks} onChange={(startTasks) => save({ startTasks })} />
        </Group>
        <Group name="Tasks">
          {models && (
            <Row name="Model" hint="For tasks that have none of their own">
              <ModelPicker catalog={models} value={s.taskModel} onChange={(taskModel) => save({ taskModel })} />
            </Row>
          )}
          <Row name="Tasks at once" hint="More use up your plan faster">
            <Stepper what="tasks at once" value={s.tasksAtOnce} max={MAX_LIMIT} onChange={(tasksAtOnce) => save({ tasksAtOnce })} />
          </Row>
        </Group>
        <Group name="Codex usage">
          <PlanRows account={app.agents.find((a) => a.agent === "codex")?.account ?? null} />
          <Switch
            name="Resume by itself"
            hint="When your plan runs out, work pauses and goes on once it resets"
            on={s.autoResume}
            onChange={(autoResume) => save({ autoResume })}
          />
        </Group>
        <Group name="Memory">
          <Switch name="Update by itself" hint="Asks before changing what you wrote" on={s.autoMemory} onChange={(autoMemory) => save({ autoMemory })} />
          {project && (
            <Row name="Keep it">
              <Pick label="Keep the memory" options={KEPT} value={project.storageMode} onPick={(to) => to !== project.storageMode && send({ type: "switchStorage" })} />
            </Row>
          )}
        </Group>
        <Group name="Worktrees">
          {project?.worktrees && <SetupRows />}
          {project?.worktrees && (
            <Row name="Folder" hint={project.worktrees.label} title={project.worktrees.path}>
              <button type="button" className="btn btn-secondary" aria-label="Change the worktrees folder" onClick={() => send({ type: "chooseWorktreeFolder" })}>
                Change…
              </button>
            </Row>
          )}
          <Switch name="Remove after merging" on={s.removeAfterMerge} onChange={(removeAfterMerge) => save({ removeAfterMerge })} />
        </Group>
        {project?.worktrees && (
          <Group name="If something is stuck">
            <Row name="Restart the coordinator" hint="Keeps the conversation and memory">
              <Restart />
            </Row>
          </Group>
        )}
      </div>
    </div>
  );
}

/** What is left of the ChatGPT plan, or why there is nothing to show. */
function PlanRows({ account }: { account: string | null }) {
  const usage = usePlan();
  const say = (text: string) => <p className="set usage muted small">{text}</p>;
  if (!usage) return say("Asking Codex…");
  if (usage.state === "failed") return say(`Codex could not say how much of your plan is used. ${usage.message}`);
  if (usage.state === "none") {
    return say(account === "API key" ? "Codex uses an API key here, which has no plan limits. OpenAI bills what you use." : "Codex is not signed in with ChatGPT here, so there is no plan to show.");
  }
  return (
    <>
      {usage.windows.map((w) => (
        <UsageRow key={w.name} window={w} />
      ))}
      {!usage.windows.length && say("Your plan has no limits that Codex tells of.")}
      {(usage.plan || usage.credits) && (
        <Row name="Plan">
          <span className="muted">{[usage.plan && `ChatGPT ${usage.plan}`, usage.credits && (usage.credits === "Unlimited" ? "unlimited credits" : `${usage.credits} credits left`)].filter(Boolean).join(", ")}</span>
        </Row>
      )}
    </>
  );
}

const list = (files: readonly string[]) => files.join(", ");

/** What each new worktree gets before Codex starts in it. */
function SetupRows() {
  const now = useStore((s) => s.setup);
  const root = useStore((s) => s.app?.project?.root);
  // Asked for again when the project moves, as this page forgets it then.
  useEffect(() => {
    send({ type: "loadSetup" });
  }, [root]);
  if (!now) return null;
  const { setup, suggested } = now;
  const save = (change: Partial<Setup>) => send({ type: "saveSetup", setup: change });
  return (
    <>
      <TextRow
        name="Setup command"
        hint="Runs in each new worktree before Codex starts, with your permissions"
        placeholder="None"
        value={setup.command}
        onSave={(command) => save({ command })}
      />
      <TextRow
        name="Files to copy"
        hint="From your folder, with commas between them. For files git ignores"
        placeholder="None"
        value={list(setup.files)}
        onSave={(files) => save({ files: files.split(",").map((f) => f.trim()).filter(Boolean) })}
      />
      {!hasSetup(setup) && hasSetup(suggested) && (
        <div className="set">
          <span className="grow muted small wrap">Suggested: {[suggested.command, list(suggested.files)].filter(Boolean).join(" and ")}</span>
          <button type="button" className="btn btn-secondary" aria-label="Use the suggested setup" onClick={() => save(suggested)}>
            Use
          </button>
        </div>
      )}
    </>
  );
}

/** Text that is saved when the user is done with it. What the host refuses stays, to be put right. */
function TextRow({ name, hint, placeholder, value, onSave }: { name: string; hint: string; placeholder: string; value: string; onSave: (text: string) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  useEffect(() => setDraft(null), [value]);
  const done = () => {
    if (draft !== null && draft.trim() !== value) onSave(draft.trim());
  };
  return (
    <div className="set">
      <Words name={name} hint={hint} />
      <input
        className="input code"
        aria-label={name}
        placeholder={placeholder}
        spellCheck={false}
        value={draft ?? value}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={done}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) done();
        }}
      />
    </div>
  );
}

function Group({ name, children }: { name: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <h2 className="label" id={id}>
        {name}
      </h2>
      <div className="cards">{children}</div>
    </section>
  );
}

function Row({ name, hint, title, children }: { name: string; hint?: string; title?: string; children: ReactNode }) {
  return (
    <div className="set">
      <Words name={name} hint={hint} title={title} />
      {children}
    </div>
  );
}

function Words({ name, hint, title }: { name: string; hint?: string | undefined; title?: string | undefined }) {
  return (
    <span className="grow" title={title}>
      <span className="block">{name}</span>
      {hint && <span className="muted small block wrap">{hint}</span>}
    </span>
  );
}

/** All of the row can be clicked. */
function Switch({ name, hint, on, onChange }: { name: string; hint?: string; on: boolean; onChange: (on: boolean) => void }) {
  const id = useId();
  return (
    <label className="set">
      <Words name={name} hint={hint} />
      <input type="checkbox" role="switch" className="switch" id={id} aria-label={name} title={hint} checked={on} onChange={(e) => onChange(e.target.checked)} />
    </label>
  );
}

function Stepper({ what, value, max, onChange }: { what: string; value: number; max: number; onChange: (value: number) => void }) {
  // Not disabled at the ends: that would take the keyboard away from the button.
  const step = (by: number) => {
    const to = Math.min(max, Math.max(1, value + by));
    if (to !== value) onChange(to);
  };
  return (
    <span className="stepper" role="group" aria-label={what}>
      <button type="button" className="icon-btn" aria-label={`Fewer ${what}`} aria-disabled={value <= 1} onClick={() => step(-1)}>
        <Icon name="minus" />
      </button>
      <output>{value}</output>
      <button type="button" className="icon-btn" aria-label={`More ${what}`} aria-disabled={value >= max} onClick={() => step(1)}>
        <Icon name="plus" />
      </button>
    </span>
  );
}

function Restart() {
  const restarts = useStore((s) => s.chat.events.filter((e) => e.type === "restarted").length);
  const [restarting, restart] = usePending(restarts);
  const [from, setFrom] = useState<number | null>(null);
  return (
    <button
      type="button"
      className="btn btn-secondary"
      disabled={restarting}
      onClick={() => {
        setFrom(restarts);
        restart();
        send({ type: "restartCoordinator" });
      }}
    >
      {restarting ? "Restarting…" : from !== null && restarts > from ? "Restarted" : "Restart"}
    </button>
  );
}
