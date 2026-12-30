import { hasTurnInProgress } from "./reduce";
import { hasCopy, type Thread } from "./schema";

/** How many threads work at once unless the settings say otherwise, and the most they can say. */
export const DEFAULT_LIMIT = 5;
export const MAX_LIMIT = 10;

/** The agent is at work. One that waits for an approval, or is done, takes up no slot. */
export const isWorking = (t: Pick<Thread, "status">): boolean => t.status === "running";

/** Its copy is being set up for the message that waits, or will be as soon as a window takes it on. */
export const startsWithSetup = (t: Pick<Thread, "setup" | "queued">): boolean => t.setup === "due" && t.queued !== null;

/** Setting up its copy did not go through, and the user has to say how to go on. */
export const setupWaits = (t: Pick<Thread, "setup">): boolean => t.setup === "asks" || t.setup === "failed";

/** The user took back its first message, so no agent has worked on it yet. */
export const notStarted = (t: Pick<Thread, "takenBack" | "agentSessionId">): boolean => !!t.takenBack && t.agentSessionId === null;

/** What a thread that has not started its queued message waits for, besides a free slot. */
export interface Wait {
  for: Thread;
  /**
   * Its work has to be merged, its turn has to end, or it has to let go of the user's folder.
   * "never": it was archived or discarded before that, so the user has to say what comes of this one.
   */
  until: "merged" | "done" | "folder" | "never";
}

/** Null when a free slot is all that keeps a queued thread from starting. */
export function waitsFor(t: Thread, all: readonly Thread[]): Wait | null {
  // One with a copy, or whose setup did not go through, was started already: only the setup is left.
  const before = t.queued?.after && !t.worktreePath && !t.setup ? all.find((x) => x.id === t.queued?.after) : undefined;
  if (before) {
    // A copy is made from what is merged, so work that is only in another copy would be missing from it.
    if (hasCopy(before) ? !before.merged : before.queued || notStarted(before) || hasTurnInProgress(before)) {
      // Restored, it can still get there, and this one goes back to waiting for that.
      return { for: before, until: before.status === "archived" ? "never" : hasCopy(before) ? "merged" : "done" };
    }
  }
  const editing = t.place === "folder" && all.find((x) => x.id !== t.id && x.place === "folder" && hasTurnInProgress(x));
  return editing ? { for: editing, until: "folder" } : null;
}

/** Its message waits for work that is not coming any more, so it starts only if the user says so. */
export const cannotStart = (t: Thread, all: readonly Thread[]): boolean => t.queued !== null && waitsFor(t, all)?.until === "never";
