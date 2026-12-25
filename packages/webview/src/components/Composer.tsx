import type { ReactNode } from "react";
import type { WebviewMessage } from "@agent-coordinator/core";
import { useStore } from "../store";
import { enter } from "./focus";
import { Icon } from "./Icon";

/** The longest message the host accepts. */
export const MAX_MESSAGE = 100_000;

/** For a control that disappears when pressed: the keyboard moves on to the page's message box. */
export function focusComposer(): void {
  enter(document.querySelector<HTMLElement>(".composer textarea"));
}

/**
 * The message box of Home and of every task. Its text is kept in the store until the
 * message shows up in the log, so a refused send, another tab or a hidden sidebar loses nothing.
 */
export function Composer({
  box,
  who,
  placeholder,
  message,
  working,
  onStop,
  blocked = false,
  waits = false,
  children,
}: {
  box: string;
  /** Who reads the message: "Codex", "the coordinator". */
  who: string;
  placeholder: string;
  message: (text: string) => WebviewMessage;
  working: boolean;
  /** Missing when the turn can only be stopped elsewhere. */
  onStop?: (() => void) | undefined;
  blocked?: boolean;
  /** Takes a message in the middle of a turn, and passes it on after that. */
  waits?: boolean;
  /** Small extras next to the send button. */
  children?: ReactNode;
}) {
  const text = useStore((s) => s.drafts[box] ?? "");
  const sending = useStore((s) => s.sending[box] !== undefined);
  const setDraft = useStore((s) => s.setDraft);
  const submit = useStore((s) => s.submit);
  const ready = !blocked && (!working || waits) && !sending && text.trim().length > 0;
  const post = () => {
    if (!ready) return;
    submit(box, text.trim(), message(text.trim()));
    focusComposer();
  };
  return (
    <div className="composer">
      <textarea
        aria-label={`Message ${who}`}
        placeholder={placeholder}
        maxLength={MAX_MESSAGE}
        rows={1}
        value={text}
        data-autofocus={working ? undefined : ""}
        onChange={(e) => setDraft(box, e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
          e.preventDefault();
          post();
        }}
      />
      {working && text.trim() && (sending || !waits) && (
        <p className="composer-hint muted small">{sending ? `Sent. It is next for ${who}.` : `You can send this once ${who} is done.`}</p>
      )}
      <div className="composer-bar">
        {children}
        {working && onStop && !ready ? (
          <button
            type="button"
            className="btn btn-send"
            aria-label="Stop"
            title="Stop"
            onClick={() => {
              onStop();
              focusComposer();
            }}
          >
            <Icon name="stop" />
          </button>
        ) : (
          <button type="button" className="btn btn-send" aria-label="Send" title="Send (Enter)" disabled={!ready} onClick={post}>
            <Icon name="send" />
          </button>
        )}
      </div>
    </div>
  );
}
