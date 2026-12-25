import { useEffect, useState } from "react";
import { Icon } from "./Icon";
import { clock } from "./time";

/** Under a message, while the pointer or the keyboard is on it: a button that copies it, and when it was sent. */
export function MessageFoot({ text, ts }: { text: string; ts: string }) {
  const [copied, setCopied] = useState(0);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(0), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <div className="msg-foot">
      <button
        type="button"
        className="icon-btn"
        aria-label={copied ? "Copied" : "Copy message"}
        title={copied ? "Copied" : "Copy"}
        onClick={() => {
          void navigator.clipboard.writeText(text).then(() => setCopied((n) => n + 1));
        }}
      >
        <Icon name={copied ? "check" : "copy"} />
      </button>
      <time className="count" dateTime={ts} title={new Date(ts).toLocaleString()}>
        {clock(ts)}
      </time>
    </div>
  );
}
