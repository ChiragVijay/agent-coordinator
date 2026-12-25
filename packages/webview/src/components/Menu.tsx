import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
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

/** The items of an open menu. Arrow keys, Home and End work; Tab leaves. `close` hears whether the keyboard should go back. */
function Items({ label, items, close, ref, at }: { label: string; items: MenuItem[]; close: (refocus: boolean) => void; ref: RefObject<HTMLDivElement | null>; at?: Point }) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (at) {
      // Beside the pointer, and never past the edge of the sidebar.
      const { width, height } = el.getBoundingClientRect();
      el.style.left = `${Math.max(4, Math.min(at.x, innerWidth - width - 4))}px`;
      el.style.top = `${Math.max(4, at.y + height + 4 > innerHeight ? Math.min(at.y - height, innerHeight - height - 4) : at.y)}px`;
    }
    (el.firstElementChild as HTMLElement | null)?.focus({ preventScroll: true });
  }, [ref, at]);
  const move = (e: React.KeyboardEvent) => {
    const all = [...(ref.current?.children ?? [])] as HTMLElement[];
    const i = all.indexOf(document.activeElement as HTMLElement);
    const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: -1 }[e.key];
    if (to !== undefined) {
      e.preventDefault();
      all.at(to % all.length)?.focus();
    } else if (e.key === "Tab") close(false);
  };
  return (
    <div className={at ? "menu at-pointer" : "menu"} role="menu" aria-label={label} ref={ref} onKeyDown={move}>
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
  );
}

/** The "more" button and its menu: rare actions, out of the way. */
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
      {open && <Items label={label} items={items} close={close} ref={list} />}
    </span>
  );
}

export interface Point {
  x: number;
  y: number;
}

/** A menu where the user right-clicked, over the whole sidebar. */
export function ContextMenu({ label, items, at, close }: { label: string; items: MenuItem[]; at: Point; close: (refocus: boolean) => void }) {
  const list = useRef<HTMLDivElement>(null);
  useDismiss(true, list, close);
  useEffect(() => {
    // What it belongs to moves away under it. A page that scrolls by itself, as a reply comes in, leaves it be.
    const gone = () => close(false);
    document.addEventListener("wheel", gone, { passive: true });
    window.addEventListener("resize", gone);
    return () => {
      document.removeEventListener("wheel", gone);
      window.removeEventListener("resize", gone);
    };
  }, [close]);
  return createPortal(<Items label={label} items={items} close={close} ref={list} at={at} />, document.body);
}
