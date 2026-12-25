/**
 * The one screen the sidebar shows. "chat" is Home, and a thread is what the user knows as a task.
 * A thread opened from Home goes back there, and Settings go back to where they were opened.
 */
export type Screen =
  | { at: "chat" | "threads" | "new-thread" | "cleanup" }
  | { at: "memory"; section?: string }
  | { at: "thread" | "review"; id: string; from?: "chat" }
  | { at: "settings"; from?: Screen };

/** Where the Back button goes. */
export function back(s: Screen): Screen {
  if (s.at === "review") return { ...s, at: "thread" };
  if (s.at === "thread") return { at: s.from ?? "threads" };
  if (s.at === "settings") return s.from ?? { at: "chat" };
  return { at: "threads" };
}

/** What VS Code keeps for the sidebar while it is hidden, since it rebuilds the page on return. */
export interface Saved {
  screen: Screen;
  /** Typed text that has not been sent yet, by the box it is in. */
  drafts: Record<string, string>;
}

/**
 * Reads saved state, which an older version may have written. Anything it does not recognise
 * falls back to the chat, the home screen.
 */
export function readSaved(raw: unknown): Saved {
  const { screen, drafts } = (raw && typeof raw === "object" ? raw : {}) as { screen?: unknown; drafts?: unknown };
  return {
    screen: isScreen(screen) ? screen : { at: "chat" },
    drafts: Object.fromEntries(
      Object.entries(drafts && typeof drafts === "object" ? drafts : {}).filter((d): d is [string, string] => typeof d[1] === "string"),
    ),
  };
}

function isScreen(raw: unknown): raw is Screen {
  const s = (raw && typeof raw === "object" ? raw : {}) as { at?: unknown; id?: unknown; from?: unknown };
  switch (s.at) {
    case "chat":
    case "threads":
    case "new-thread":
    case "cleanup":
    case "memory":
      return true;
    case "thread":
    case "review":
      return typeof s.id === "string" && s.id !== "";
    case "settings":
      return s.from === undefined || isScreen(s.from);
    default:
      return false;
  }
}
