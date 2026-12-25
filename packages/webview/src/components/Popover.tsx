import { type ReactNode, useRef, useState } from "react";
import { useDismiss } from "./Menu";

/** A small button, and what opens over the page when it is pressed. */
export function Popover({
  label,
  title = label,
  className,
  button,
  children,
}: {
  /** What a screen reader calls the button. */
  label: string;
  title?: string | undefined;
  className: string;
  button: ReactNode;
  /** `close` gives the keyboard back to the button. */
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const control = useRef<HTMLButtonElement>(null);
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) control.current?.focus();
  };
  useDismiss(open, root, close);
  return (
    // Tab leads through it and on to the page, which closes it.
    <span className="menu-root" ref={root} onBlur={(e) => e.relatedTarget && !root.current?.contains(e.relatedTarget) && setOpen(false)}>
      <button type="button" ref={control} className={className} aria-label={label} title={title} aria-expanded={open} onClick={() => setOpen(!open)}>
        {button}
      </button>
      {open && children(() => close(true))}
    </span>
  );
}
