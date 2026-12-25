import { type CSSProperties, useEffect, useRef, useState } from "react";
import { effortLabel, layered, type ModelCatalog, type ModelChoice, NO_CHOICE, resolveModel } from "@agent-coordinator/core";
import { Icon } from "./Icon";
import { Options } from "./Pick";
import { Popover } from "./Popover";

interface PickerProps {
  catalog: ModelCatalog;
  /** What the settings say, for a task that can differ from them. */
  under?: ModelChoice | undefined;
  value: ModelChoice | null;
  onChange: (choice: ModelChoice) => void;
}

const nameOf = (catalog: ModelCatalog, id: string | null) => catalog.models.find((m) => m.id === id)?.name ?? id ?? "Default";

/** Which model answers, and how hard it thinks. Nothing shows when the agent does not say what it offers. */
export function ModelPicker({ catalog, ...props }: Omit<PickerProps, "catalog"> & { catalog: ModelCatalog | null | undefined }) {
  if (!catalog?.models.length) return null;
  const now = resolveModel(catalog, layered(props.under ?? NO_CHOICE, props.value));
  const name = nameOf(catalog, now.model);
  const effort = now.effort && effortLabel(now.effort);
  return (
    <Popover
      label={`Model: ${name}${effort ? `, ${effort} reasoning` : ""}`}
      title="Model and reasoning"
      className="tool-btn model"
      button={
        <>
          <span className="model-name">{name}</span>
          {effort && <span className="muted">{effort}</span>}
          <Icon name="chevron" />
        </>
      }
    >
      {() => <Choices catalog={catalog} {...props} />}
    </Popover>
  );
}

/** Both in one menu. It stays open, so the model and its reasoning can be set in one go. */
function Choices({ catalog, under = NO_CHOICE, value, onChange }: PickerProps) {
  const { model, effort } = value ?? NO_CHOICE;
  const now = resolveModel(catalog, layered(under, value));
  const usual = resolveModel(catalog, under);
  const usualEffort = resolveModel(catalog, layered(under, model ? { model, effort: null } : null)).effort;
  const effortsOf = (id: string | null) => catalog.models.find((m) => m.id === id)?.efforts ?? [];
  const efforts = effortsOf(now.model);
  // The model in use may be the user's own, which Codex does not list.
  const listed = catalog.models.some((m) => m.id === usual.model);
  const models = listed ? catalog.models : [{ id: usual.model ?? "", name: nameOf(catalog, usual.model), description: "" }, ...catalog.models];

  return (
    <div className="popover choices" role="group" aria-label="Model and reasoning">
      {efforts.length > 1 && (
        <Reasoning
          key={now.model}
          efforts={efforts}
          value={now.effort}
          usual={usualEffort}
          onChange={(e) => onChange({ model, effort: e === usualEffort ? null : e })}
        />
      )}
      <span className="label" aria-hidden="true">
        Model
      </span>
      <Options
        label="Model"
        options={models.map((m) => ({ value: m.id, label: m.name, title: m.description, usual: m.id === (usual.model ?? "") }))}
        value={now.model ?? ""}
        onPick={(picked) => {
          const id = picked === (usual.model ?? "") ? null : picked;
          onChange({ model: id, effort: effort && effortsOf(picked).includes(effort) ? effort : null });
        }}
      />
    </div>
  );
}

/** One slider from the least thinking to the most, with a stop for each level the model has. */
function Reasoning({ efforts, value, usual, onChange }: { efforts: readonly string[]; value: string | null; usual: string | null; onChange: (effort: string) => void }) {
  const saved = Math.max(0, efforts.indexOf(value ?? ""));
  const [at, setAt] = useState(saved);
  useEffect(() => setAt(saved), [saved]);
  const slider = useRef<HTMLInputElement>(null);
  // Saved when the slider is let go of: React's own onChange fires at every stop on the way.
  const save = useRef(onChange);
  save.current = onChange;
  useEffect(() => {
    const el = slider.current!;
    const done = () => save.current(efforts[Number(el.value)]!);
    el.addEventListener("change", done);
    return () => el.removeEventListener("change", done);
  }, [efforts]);
  const last = efforts.length - 1;
  const label = effortLabel(efforts[at] ?? efforts[last]!);
  return (
    <div className="reasoning">
      <div className="row">
        <span className="label grow">Reasoning</span>
        {efforts[at] === usual && <span className="usual">Default</span>}
        <strong>{label}</strong>
      </div>
      <div className="track" style={{ "--at": at / last } as CSSProperties}>
        {efforts.map((e, i) => (
          <i key={e} className={i <= at ? "on" : undefined} style={{ left: `${(i / last) * 100}%` }} />
        ))}
        <input
          ref={slider}
          type="range"
          aria-label="Reasoning"
          aria-valuetext={label}
          min={0}
          max={last}
          step={1}
          value={at}
          onChange={(e) => setAt(Number(e.target.value))}
        />
      </div>
      <div className="row small muted" aria-hidden="true">
        <span className="grow">Faster</span>
        <span>Smarter</span>
      </div>
    </div>
  );
}
