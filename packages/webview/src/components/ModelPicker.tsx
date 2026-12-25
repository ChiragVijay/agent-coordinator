import { type RefObject, useEffect, useRef } from "react";
import { effortLabel, layered, type ModelCatalog, type ModelChoice, NO_CHOICE, resolveModel } from "@agent-coordinator/core";
import { Icon } from "./Icon";
import { Popover } from "./Popover";

interface PickerProps {
  catalog: ModelCatalog;
  /** What the settings say, for a thread that can differ from them. */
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
        </>
      }
    >
      {(root) => <Choices catalog={catalog} {...props} root={root} />}
    </Popover>
  );
}

/** Both lists in one menu. It stays open, so the model and its reasoning can be set in one go. */
function Choices({ catalog, under = NO_CHOICE, value, onChange, root }: PickerProps & { root: RefObject<HTMLElement | null> }) {
  const { model, effort } = value ?? NO_CHOICE;
  const now = resolveModel(catalog, layered(under, value));
  const usual = resolveModel(catalog, under);
  const usualEffort = resolveModel(catalog, layered(under, model ? { model, effort: null } : null)).effort;
  const effortsOf = (id: string | null) => catalog.models.find((m) => m.id === id)?.efforts ?? [];
  const efforts = effortsOf(now.model);
  // The model in use may be the user's own, which Codex does not list.
  const listed = catalog.models.some((m) => m.id === usual.model);
  const models = listed ? catalog.models : [{ id: usual.model, name: nameOf(catalog, usual.model), description: "" }, ...catalog.models];

  const list = useRef<HTMLDivElement>(null);
  const items = () => [...(list.current?.querySelectorAll<HTMLElement>("button") ?? [])];
  useEffect(() => {
    items().find((b) => b.getAttribute("aria-checked") === "true")?.focus();
  }, []);
  const move = (e: React.KeyboardEvent) => {
    const all = items();
    const at = all.indexOf(document.activeElement as HTMLElement);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: -1 }[e.key];
    if (to !== undefined) {
      e.preventDefault();
      all.at(to % all.length)?.focus();
    } else if (e.key === "Tab") {
      e.preventDefault();
      root.current?.querySelector("button")?.click();
      root.current?.querySelector("button")?.focus();
    }
  };

  return (
    <div className="popover choices" role="menu" aria-label="Model and reasoning" ref={list} onKeyDown={move}>
      <div role="group" aria-label="Model" className="choice-models">
        <span className="label">Model</span>
        {models.map((m) => (
          <Choice
            key={m.id}
            name={m.name}
            title={m.description}
            picked={m.id === now.model}
            usual={m.id === usual.model}
            onPick={() => {
              const id = m.id === usual.model ? null : m.id;
              onChange({ model: id, effort: effort && effortsOf(m.id).includes(effort) ? effort : null });
            }}
          />
        ))}
      </div>
      {efforts.length > 1 && (
        <div role="group" aria-label="Reasoning">
          <span className="label">Reasoning</span>
          {efforts.map((e) => (
            <Choice
              key={e}
              name={effortLabel(e)}
              picked={e === now.effort}
              usual={e === usualEffort}
              onPick={() => onChange({ model, effort: e === usualEffort ? null : e })}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function Choice({ name, title, picked, usual, onPick }: { name: string; title?: string; picked: boolean; usual: boolean; onPick: () => void }) {
  return (
    <button type="button" role="menuitemradio" aria-checked={picked} tabIndex={-1} className="menu-item" title={title} onClick={onPick}>
      <span className="grow">{name}</span>
      {usual && <span className="usual"> Default</span>}
      <span className="tick">{picked && <Icon name="check" />}</span>
    </button>
  );
}
