import { type ReactNode, type RefObject, useRef, useState } from "react";
import { useDismiss } from "./Menu";

/** A small button in a message box, and what opens over the box when it is pressed. */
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
  children: (root: RefObject<HTMLElement | null>) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const control = useRef<HTMLButtonElement>(null);
  useDismiss(open, root, (refocus) => {
    setOpen(false);
    if (refocus) control.current?.focus();
  });
  return (
    <span className="menu-root" ref={root}>
      <button type="button" ref={control} className={className} aria-label={label} title={title} aria-expanded={open} onClick={() => setOpen(!open)}>
        {button}
      </button>
      {open && children(root)}
    </span>
  );
}
