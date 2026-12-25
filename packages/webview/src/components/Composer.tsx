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
 * The message box of the chat and of every thread. Its text is kept in the store until the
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
  /** Small extras for the box's lower left corner. */
  children?: ReactNode;
}) {
  const text = useStore((s) => s.drafts[box] ?? "");
  const sending = useStore((s) => s.sending[box] !== undefined);
  const setDraft = useStore((s) => s.setDraft);
  const submit = useStore((s) => s.submit);
  const ready = !blocked && !working && !sending && text.trim().length > 0;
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
      <div className="composer-bar">
        <span className="grow">
          {working && text.trim() ? (
            <span className="muted small">You can send this once {who} is done.</span>
          ) : (
            children
          )}
        </span>
        {working && onStop ? (
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => {
              onStop();
              focusComposer();
            }}
          >
            <Icon name="stop" />
            Stop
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
