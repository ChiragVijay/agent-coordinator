import { create } from "zustand";
import type {
  AppState,
  CleanupCandidate,
  HostMessage,
  MergeCheck,
  MergeResult,
  ThreadDiff,
  ThreadEvent,
} from "@agent-coordinator/core";
import { loadUiState, saveUiState, send } from "./host";

export type Tab = "chat" | "threads" | "memory";
export type Route = { tab: Tab; threadId: string | null; newThread: boolean; review: boolean; cleanup: boolean };

/** What an agent is doing right now: streamed text not yet stored, and its current step. */
export interface Live {
  text: Record<string, string>;
  activity: string | null;
}

interface UiStore {
  app: AppState | null;
  route: Route;
  events: Record<string, { events: ThreadEvent[]; skipped: number }>;
  /** Events sent for a thread whose log was still loading. */
  early: Record<string, ThreadEvent[]>;
  live: Record<string, Live>;
  diffs: Record<string, { diff: ThreadDiff | null; error: string | null }>;
  preflight: Record<string, { checks: MergeCheck[]; message: string }>;
  mergeResults: Record<string, MergeResult>;
  cleanup: CleanupCandidate[] | null;
  busy: string | null;
  error: string | null;
  /** Counts errors, so the same message twice still reads as a new error. */
  errorSeq: number;
  filter: string;
  showArchived: boolean;
  go(route: Partial<Route>): void;
  openThread(id: string): void;
  openReview(id: string): void;
  openCleanup(): void;
  /** Forgets the last merge checks, so the merge sheet waits for fresh ones. */
  clearPreflight(id: string): void;
  setFilter(f: string): void;
  toggleArchived(): void;
  dismissError(): void;
  onHost(msg: HostMessage): void;
}

const saved = loadUiState<{ route: Route }>();
const initialRoute: Route = { tab: "threads", threadId: null, newThread: false, review: false, cleanup: false, ...saved.route };

export const useStore = create<UiStore>((set, get) => ({
  app: null,
  route: initialRoute,
  events: {},
  early: {},
  live: {},
  diffs: {},
  preflight: {},
  mergeResults: {},
  cleanup: null,
  busy: null,
  error: null,
  errorSeq: 0,
  filter: "",
  showArchived: false,
  go(route) {
    const next = { ...get().route, ...route };
    if (route.tab && route.threadId === undefined) next.threadId = null;
    if (route.tab && route.newThread === undefined) next.newThread = false;
    if (route.review === undefined && (route.tab !== undefined || route.threadId !== undefined || route.newThread)) next.review = false;
    if (route.cleanup === undefined && (route.tab !== undefined || route.threadId !== undefined || route.newThread)) next.cleanup = false;
    saveUiState({ route: next });
    set({ route: next });
  },
  openThread(id) {
    get().go({ tab: "threads", threadId: id, newThread: false });
    send({ type: "loadEvents", id });
  },
  openReview(id) {
    const { [id]: _old, ...mergeResults } = get().mergeResults;
    set({ mergeResults });
    get().go({ tab: "threads", threadId: id, newThread: false, review: true });
    send({ type: "loadDiff", id });
  },
  openCleanup() {
    get().go({ tab: "threads", threadId: null, newThread: false, cleanup: true });
    send({ type: "listCleanup" });
  },
  clearPreflight(id) {
    const { [id]: _old, ...preflight } = get().preflight;
    set({ preflight });
  },
  setFilter: (filter) => set({ filter }),
  toggleArchived: () => set({ showArchived: !get().showArchived }),
  dismissError: () => set({ error: null }),
  onHost(msg) {
    switch (msg.type) {
      case "state": {
        const { route } = get();
        // Drop a route to a thread that no longer exists.
        if (route.threadId && !msg.state.threads.some((t) => t.id === route.threadId)) {
          get().go({ threadId: null });
        }
        set({ app: msg.state });
        return;
      }
      case "events": {
        // Events that arrived while this read was on its way may or may not be in it.
        const { [msg.threadId]: early = [], ...rest } = get().early;
        const events = withNew(msg.events, early);
        set({ events: { ...get().events, [msg.threadId]: { events, skipped: msg.skipped } }, early: rest });
        return;
      }
      case "appendEvents": {
        const log = get().events[msg.threadId];
        const live = get().live[msg.threadId];
        const patch: Partial<UiStore> = {};
        if (log) patch.events = { ...get().events, [msg.threadId]: { ...log, events: withNew(log.events, msg.events) } };
        else patch.early = { ...get().early, [msg.threadId]: [...(get().early[msg.threadId] ?? []), ...msg.events] };
        if (live) {
          // Streamed text gives way to the stored message once it arrives.
          const text = { ...live.text };
          for (const e of msg.events) if (e.type === "agent-message") delete text[e.payload.itemId];
          if (msg.events.some((e) => e.type === "turn-complete")) for (const k of Object.keys(text)) delete text[k];
          patch.live = { ...get().live, [msg.threadId]: { ...live, text } };
        }
        set(patch);
        return;
      }
      case "delta": {
        const live = get().live[msg.threadId] ?? { text: {}, activity: null };
        const text = { ...live.text, [msg.itemId]: (live.text[msg.itemId] ?? "") + msg.text };
        set({ live: { ...get().live, [msg.threadId]: { ...live, text } } });
        return;
      }
      case "activity": {
        const live = get().live[msg.threadId] ?? { text: {}, activity: null };
        set({ live: { ...get().live, [msg.threadId]: { ...live, activity: msg.text } } });
        return;
      }
      case "diff":
        set({ diffs: { ...get().diffs, [msg.threadId]: { diff: msg.diff, error: msg.error } } });
        return;
      case "mergePreflight":
        set({ preflight: { ...get().preflight, [msg.threadId]: { checks: msg.checks, message: msg.message } } });
        return;
      case "mergeResult":
        set({ mergeResults: { ...get().mergeResults, [msg.threadId]: msg.result } });
        return;
      case "cleanup":
        set({ cleanup: msg.candidates });
        return;
      case "openReview":
        get().openReview(msg.id);
        return;
      case "openCleanup":
        get().openCleanup();
        return;
      case "busy":
        set({ busy: msg.busy ? (msg.label ?? "Working…") : null });
        return;
      case "error":
        set({ error: msg.message, errorSeq: get().errorSeq + 1, busy: null });
        return;
      case "openThread":
        get().openThread(msg.id);
        return;
      case "navigate":
        if (msg.view === "new-thread") get().go({ tab: "threads", threadId: null, newThread: true });
        else get().go({ tab: msg.view });
        return;
    }
  },
}));

/**
 * Adds the events from `more` that `log` does not end with already. The host can send an event
 * both in a thread's history and on its own, when the two cross; it is only ever at the end.
 */
export function withNew(log: readonly ThreadEvent[], more: readonly ThreadEvent[]): ThreadEvent[] {
  const tail = new Set(log.slice(-Math.max(more.length, 1) * 2).map((e) => JSON.stringify(e)));
  return [...log, ...more.filter((e) => !tail.has(JSON.stringify(e)))];
}
