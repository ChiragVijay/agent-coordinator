import { effortLabel, layered, type ModelCatalog, type ModelChoice, NO_CHOICE, resolveModel } from "@agent-coordinator/core";
import { Icon } from "./Icon";

/**
 * Which model answers, and how hard it thinks. What applies when nothing is picked is marked
 * "default" in the lists. Nothing shows when the agent does not say what it offers.
 */
export function ModelPicker({
  catalog,
  under = NO_CHOICE,
  value,
  onChange,
}: {
  catalog: ModelCatalog | null | undefined;
  /** What the settings say, for a thread that can differ from them. */
  under?: ModelChoice | undefined;
  value: ModelChoice | null;
  onChange: (choice: ModelChoice) => void;
}) {
  if (!catalog?.models.length) return null;
  const { model, effort } = value ?? NO_CHOICE;
  const now = resolveModel(catalog, layered(under, value));
  const usual = resolveModel(catalog, under);
  const nameOf = (id: string | null) => catalog.models.find((m) => m.id === id)?.name ?? id ?? "Default";
  const efforts = (id: string | null) => catalog.models.find((m) => m.id === id)?.efforts ?? [];
  const usualEffort = resolveModel(catalog, layered(under, model ? { model, effort: null } : null)).effort;

  const pickModel = (id: string | null) => {
    const kept = effort && efforts(id ?? usual.model).includes(effort) ? effort : null;
    onChange({ model: id, effort: kept });
  };
  return (
    <span className="picks">
      <Pick
        label="Model"
        shown={nameOf(now.model)}
        value={model && model !== usual.model ? model : ""}
        options={[["", `${nameOf(usual.model)} (default)`], ...catalog.models.filter((m) => m.id !== usual.model).map((m) => [m.id, m.name] as const)]}
        title={catalog.models.find((m) => m.id === now.model)?.description}
        onPick={pickModel}
      />
      {now.effort && efforts(now.model).length > 1 && (
        <Pick
          label="Reasoning"
          shown={effortLabel(now.effort)}
          value={effort && now.effort !== usualEffort ? now.effort : ""}
          options={efforts(now.model).map((e) => (e === usualEffort ? ["", `${effortLabel(e)} (default)`] : [e, effortLabel(e)]))}
          title="How hard it thinks. More is slower and uses more of your plan."
          onPick={(e) => onChange({ model, effort: e })}
        />
      )}
    </span>
  );
}

/** A plain list box under a short label: closed, it shows only what is picked. */
function Pick({
  label,
  shown,
  value,
  options,
  title,
  onPick,
}: {
  label: string;
  shown: string;
  value: string;
  options: (readonly [value: string, label: string])[];
  title?: string | undefined;
  onPick: (value: string | null) => void;
}) {
  return (
    <span className="pick line-btn" title={title}>
      <span className="pick-text" aria-hidden="true">
        {shown}
      </span>
      <Icon name="chevron" />
      <select aria-label={label} value={value} onChange={(e) => onPick(e.target.value || null)}>
        {options.map(([v, text]) => (
          <option key={v} value={v}>
            {text}
          </option>
        ))}
      </select>
    </span>
  );
}
