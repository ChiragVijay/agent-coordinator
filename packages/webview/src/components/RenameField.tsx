import { useEffect, useRef, useState } from "react";
import type { Thread } from "@agent-coordinator/core";
import { send } from "../host";

/** A task's name, being changed. `onDone` hears whether the keyboard ended it, and so has to go somewhere. */
export function RenameField({ thread, onDone }: { thread: Thread; onDone: (byKey: boolean) => void }) {
  const [value, setValue] = useState(thread.name);
  const ref = useRef<HTMLInputElement>(null);
  // Enter, Escape and blur can each end the edit, and removing the field can fire a blur of
  // its own. Only the first one counts, so Escape never turns into a rename.
  const finished = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (save: boolean, byKey: boolean) => {
    if (finished.current) return;
    finished.current = true;
    const name = value.trim();
    if (save && name && name !== thread.name) send({ type: "renameThread", id: thread.id, name });
    onDone(byKey);
  };
  return (
    <input
      ref={ref}
      className="rename"
      aria-label="Task name"
      value={value}
      maxLength={80}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => finish(true, false)}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || (e.key !== "Enter" && e.key !== "Escape")) return;
        finish(e.key === "Enter", true);
      }}
    />
  );
}
