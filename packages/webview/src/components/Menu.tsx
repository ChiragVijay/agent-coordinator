import { type RefObject, useEffect, useRef, useState } from "react";
import { Icon, type IconName } from "./Icon";

/** Closes something that opened over the page on Escape, or when the user clicks or goes elsewhere. */
export function useDismiss(open: boolean, inside: RefObject<HTMLElement | null>, close: (refocus: boolean) => void): void {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!open) return;
    const pointer = (e: Event) => {
      if (!inside.current?.contains(e.target as Node)) latest.current(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") latest.current(true);
    };
    const blur = () => latest.current(false);
    document.addEventListener("pointerdown", pointer);
    document.addEventListener("keydown", key);
    window.addEventListener("blur", blur);
    return () => {
      document.removeEventListener("pointerdown", pointer);
      document.removeEventListener("keydown", key);
      window.removeEventListener("blur", blur);
    };
  }, [open, inside]);
}

export interface MenuItem {
  label: string;
  icon: IconName;
  danger?: boolean;
  run: () => void;
}

/** The "more" button and its menu: rare actions, out of the way. Arrow keys, Home, End and Escape work. */
export function Menu({ label, items }: { label: string; items: MenuItem[] }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) button.current?.focus();
  };
  useDismiss(open, root, close);
  useEffect(() => {
    if (open) (list.current?.firstElementChild as HTMLElement | null)?.focus();
  }, [open]);

  const move = (e: React.KeyboardEvent) => {
    const all = [...(list.current?.children ?? [])] as HTMLElement[];
    const at = all.indexOf(document.activeElement as HTMLElement);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: -1 }[e.key];
    if (to !== undefined) {
      e.preventDefault();
      all.at(to % all.length)?.focus();
    } else if (e.key === "Tab") close(false);
  };

  return (
    <span className="menu-root" ref={root}>
      <button
        type="button"
        ref={button}
        className="icon-btn"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Icon name="more" />
      </button>
      {open && (
        <div className="menu" role="menu" aria-label={label} ref={list} onKeyDown={move}>
          {items.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              tabIndex={-1}
              className={item.danger ? "menu-item danger" : "menu-item"}
              onClick={() => {
                close(true);
                item.run();
              }}
            >
              <Icon name={item.icon} />
              {item.label}
            </button>
          ))}
        </div>
      )}
    </span>
  );
}
