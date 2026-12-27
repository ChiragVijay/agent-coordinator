/** Pages that open over another one, and go back to it. */
type Over = "settings" | "new-thread" | "cleanup";

/**
 * The one screen the sidebar shows. "chat" is Home, and a thread is what the user knows as a task.
 * Back always goes to the page the user came from.
 */
export type Screen =
  | { at: "chat" | "threads" }
  | { at: "memory"; section?: string }
  | { at: "thread"; id: string; from?: "chat" }
  /** `direct`: opened from Home or the list, without the task's own page in between. */
  | { at: "review"; id: string; from?: "chat"; direct?: true }
  | { at: Over; from?: Screen };

/** Where the Back button goes. */
export function back(s: Screen): Screen {
  switch (s.at) {
    case "review":
      return s.direct ? { at: s.from ?? "threads" } : taskOf(s);
    case "thread":
      return { at: s.from ?? "threads" };
    case "settings":
      return s.from ?? { at: "chat" };
    case "new-thread":
    case "cleanup":
      return s.from ?? { at: "threads" };
    default:
      return { at: "chat" };
  }
}

/** The page of the task whose changes these are. */
export const taskOf = ({ id, from }: { id: string; from?: "chat" }): Screen => ({ at: "thread", id, ...(from && { from }) });

/** What the Back button is called. */
export function backLabel(s: Screen): string {
  const to = back(s).at;
  return to === "chat" ? "Back to Home" : to === "threads" ? "Back to tasks" : to === "thread" ? "Back to the task" : "Back";
}

/** Opens a page over this one. One that is open further down already is gone back to. */
export function over(at: Over, s: Screen): Screen {
  for (let x: Screen | undefined = s; x; x = "from" in x && typeof x.from === "object" ? x.from : undefined) if (x.at === at) return x;
  return { at, from: s };
}

/** What VS Code keeps for the sidebar while it is hidden, since it rebuilds the page on return. */
export interface Saved {
  screen: Screen;
  /** Typed text that has not been sent yet, by the box it is in. */
  drafts: Record<string, string>;
  /** What was sent from a box and had not shown up in its log yet. */
  unsure: Record<string, string>;
}

/**
 * Reads saved state, which an older version may have written. Anything it does not recognise
 * falls back to the chat, the home screen.
 */
export function readSaved(raw: unknown): Saved {
  const { screen, drafts, unsure } = (raw && typeof raw === "object" ? raw : {}) as Record<keyof Saved, unknown>;
  return {
    screen: isScreen(screen) ? screen : { at: "chat" },
    drafts: texts(drafts),
    unsure: texts(unsure),
  };
}

const texts = (raw: unknown): Record<string, string> =>
  Object.fromEntries(Object.entries(raw && typeof raw === "object" ? raw : {}).filter((d): d is [string, string] => typeof d[1] === "string"));

function isScreen(raw: unknown): raw is Screen {
  const s = (raw && typeof raw === "object" ? raw : {}) as { at?: unknown; id?: unknown; from?: unknown };
  switch (s.at) {
    case "chat":
    case "threads":
    case "memory":
      return true;
    case "thread":
    case "review":
      return typeof s.id === "string" && s.id !== "";
    case "settings":
    case "new-thread":
    case "cleanup":
      return s.from === undefined || isScreen(s.from);
    default:
      return false;
  }
}
