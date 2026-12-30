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
  /** Its work has to be merged, its turn has to end, or it has to let go of the user's folder. */
  until: "merged" | "done" | "folder";
}

/** Null when a free slot is all that keeps a queued thread from starting. */
export function waitsFor(t: Thread, all: readonly Thread[]): Wait | null {
  const before = t.queued?.after ? all.find((x) => x.id === t.queued?.after) : undefined;
  if (before) {
    // A copy is made from what is merged, so work that is only in another copy would be missing from it.
    if (hasCopy(before) ? !before.merged : before.queued || notStarted(before) || hasTurnInProgress(before)) {
      return { for: before, until: hasCopy(before) ? "merged" : "done" };
    }
  }
  const editing = t.place === "folder" && all.find((x) => x.id !== t.id && x.place === "folder" && hasTurnInProgress(x));
  return editing ? { for: editing, until: "folder" } : null;
}
