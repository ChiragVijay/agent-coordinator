import { type ReactNode, useState } from "react";
import { MessageFoot } from "./MessageFoot";

/** Text that can be long: its first lines, and all of it on request. The children share the last row with that button. */
export function Clamp({ text, lines, children }: { text: string; lines: number; children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const long = text.length > lines * 60 || text.split("\n").length > lines;
  return (
    <>
      <p className={long && !open ? "pre clamped" : "pre"} style={long && !open ? { WebkitLineClamp: lines } : undefined}>
        {text}
      </p>
      {(long || children) && (
        <div className="row">
          {children}
          {long && (
            <button type="button" className="line-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
              {open ? "Show less" : "Show all"}
            </button>
          )}
        </div>
      )}
    </>
  );
}

/** What an agent was asked. A very long message is folded, so the answer is not pages away from the question. */
export function UserMessage({
  text,
  ts,
  from,
  children,
}: {
  text: string;
  /** When it was sent, if it has been. */
  ts?: string;
  /** Whose words they are, when not the user's own. */
  from?: string | undefined;
  /** What can be done with it. */
  children?: ReactNode;
}) {
  return (
    <div className="said mine">
      <div className="msg">
        {from && <p className="muted small">{from}</p>}
        <Clamp text={text} lines={12}>
          {children}
        </Clamp>
      </div>
      {ts && <MessageFoot text={text} ts={ts} />}
    </div>
  );
}
