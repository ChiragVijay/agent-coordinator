import { type ReactNode, useEffect, useRef } from "react";
import { Icon, type IconName } from "./Icon";
import { Popover } from "./Popover";

export interface Option<T extends string> {
  value: T;
  label: string;
  /** A second line, for options whose name does not say it all. */
  hint?: string;
  title?: string;
  /** Drawn before the name. */
  sample?: ReactNode;
  /** What it is when nobody picks. */
  usual?: boolean;
}

/** A list to pick one from. The keyboard starts at the one in use. */
export function Options<T extends string>({ label, options, value, onPick }: { label: string; options: readonly Option<T>[]; value: T; onPick: (value: T) => void }) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    (list.current?.querySelector<HTMLElement>('[tabindex="0"]') ?? null)?.focus();
  }, []);
  const move = (e: React.KeyboardEvent) => {
    const all = [...(list.current?.querySelectorAll<HTMLElement>('[role="radio"]') ?? [])];
    const at = all.indexOf(document.activeElement as HTMLElement);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: -1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    all.at(to % all.length)?.focus();
  };
  return (
    <div role="radiogroup" aria-label={label} ref={list} onKeyDown={move}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          tabIndex={o.value === value ? 0 : -1}
          className={o.hint ? "menu-item two" : "menu-item"}
          title={o.title}
          onClick={() => onPick(o.value)}
        >
          {o.sample}
          <span className="grow">
            {o.label}
            {o.hint && <span className="usual block">{o.hint}</span>}
          </span>
          {o.usual && <span className="usual"> Default</span>}
          <span className="tick">{o.value === value && <Icon name="check" />}</span>
        </button>
      ))}
    </div>
  );
}

/** A small button that says what is picked, and opens the list. */
export function Pick<T extends string>({
  label,
  options,
  value,
  onPick,
  icon,
}: {
  label: string;
  options: readonly Option<T>[];
  value: T;
  onPick: (value: T) => void;
  icon?: IconName;
}) {
  const now = options.find((o) => o.value === value)?.label ?? value;
  return (
    <Popover
      label={`${label}: ${now}`}
      title={label}
      className="tool-btn"
      button={
        <>
          {icon && <Icon name={icon} />}
          {now}
          <Icon name="chevron" />
        </>
      }
    >
      {(close) => (
        <div className="popover choices">
          <Options
            label={label}
            options={options}
            value={value}
            onPick={(v) => {
              onPick(v);
              close();
            }}
          />
        </div>
      )}
    </Popover>
  );
}
