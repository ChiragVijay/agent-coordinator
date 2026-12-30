import { cannotStart, hasTurnInProgress, setupWaits, type Thread } from "@agent-coordinator/core";
import { send } from "../host";
import type { Screen } from "../screen";
import { useStore } from "../store";
import type { MenuItem } from "./Menu";
import { goesOnAt, type Now, restorable, wants } from "./threads";

/** What can be done with a task without opening it. The menus and the buttons in the list agree on this. */
export interface Can {
  /** It waits for the user, who can leave it at that. */
  settle: boolean;
  unsettle: boolean;
  archive: boolean;
  restore: boolean;
}

export function can(now: Now, t: Thread): Can {
  const { app, starting } = now;
  const free = !hasTurnInProgress(t) && !starting.includes(t.id) && !app.merging.includes(t.id) && !app.elsewhere.includes(t.id);
  const active = free && t.status !== "archived";
  return {
    // Work that has not begun is not done: it is started anyway, or archived.
    settle: active && !cannotStart(t, app.threads) && (wants(now, t) !== null || goesOnAt(now, t) !== null),
    unsettle: active && t.markedDone,
    archive: active,
    restore: free && t.status === "archived" && restorable(t),
  };
}

/** These take a task away from where it was, so each says so and can be taken back. */
export const settle = (t: Thread) =>
  useStore.getState().act({ type: "markDone", id: t.id, done: true }, { text: `Marked ${t.name} as done.`, undo: { type: "markDone", id: t.id, done: false } });
export const archive = (t: Thread) =>
  useStore.getState().act({ type: "archiveThread", id: t.id }, { text: `Archived ${t.name}.`, ...(restorable(t) && { undo: { type: "restoreThread", id: t.id } as const }) });
export const restore = (t: Thread) => send({ type: "restoreThread", id: t.id });

/** Everything a task's menu offers. `review` is where its changes are, for a menu that is not on its own page. */
export function taskMenu(now: Now, t: Thread, { rename, review }: { rename: () => void; review?: Screen }): MenuItem[] {
  const may = can(now, t);
  const want = wants(now, t);
  const items: (MenuItem | false)[] = [
    !!review && (want === "Ready to review" || want === "Merge failed") && { label: "Review and merge", icon: "branch", run: () => useStore.getState().go(review) },
    // One whose setup waits for an answer gets it on its own page, which says what running it means.
    !!review && !!t.queued && !setupWaits(t) && t.status === "idle" && may.archive && { label: cannotStart(t, now.app.threads) ? "Start anyway" : "Start now", icon: "send", run: () => send({ type: "startThread", id: t.id }) },
    !!review && !!t.limited && !t.queued && !t.merged && may.archive && { label: "Resume now", icon: "send", run: () => send({ type: "resumeThread", id: t.id }) },
    !!review && hasTurnInProgress(t) && !now.app.elsewhere.includes(t.id) && { label: "Stop", icon: "stop", run: () => send({ type: "interruptTurn", id: t.id }) },
    may.settle && { label: "Mark as done", icon: "check", run: () => settle(t) },
    may.unsettle && { label: "Mark as not done", icon: "undo", run: () => send({ type: "markDone", id: t.id, done: false }) },
    { label: "Rename", icon: "edit", run: rename },
    !!t.worktreePath && { label: "Open its copy in a new window", icon: "window", run: () => send({ type: "openWorktree", id: t.id, newWindow: true }) },
    !!t.worktreePath && { label: "Open a terminal here", icon: "terminal", run: () => send({ type: "openWorktree", id: t.id, newWindow: false }) },
    may.archive && { label: "Archive", icon: "archive", run: () => archive(t) },
    !!review && may.restore && { label: "Restore", icon: "undo", run: () => restore(t) },
    // Its agent works in the copy, and a merge has plans of its own for it.
    (may.archive || t.status === "archived") && !t.discarded && !!(t.worktreePath || t.branch) && { label: "Discard…", icon: "trash", danger: true, run: () => send({ type: "discardThread", id: t.id }) },
  ];
  return items.filter((i) => i !== false);
}
