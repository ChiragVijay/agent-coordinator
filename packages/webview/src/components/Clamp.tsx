import { useState } from "react";

/** Text that can be long: its first lines, and all of it on request. */
export function Clamp({ text, lines }: { text: string; lines: number }) {
  const [open, setOpen] = useState(false);
  const long = text.length > lines * 60 || text.split("\n").length > lines;
  return (
    <div>
      <p className={long && !open ? "task clamped" : "task"} style={long && !open ? { WebkitLineClamp: lines } : undefined}>
        {text}
      </p>
      {long && (
        <button type="button" className="line-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Show less" : "Show all"}
        </button>
      )}
    </div>
  );
}

/** What the user wrote. A very long message is folded, so the answer is not pages away from the question. */
export function UserMessage({ text }: { text: string }) {
  return (
    <div className="msg">
      <Clamp text={text} lines={12} />
    </div>
  );
}
