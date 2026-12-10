import { create } from "zustand";
import type { AppState, HostMessage, ThreadEvent } from "@agent-coordinator/core";
import { loadUiState, saveUiState, send } from "./host";

export type Tab = "chat" | "threads" | "memory";
export type Route = { tab: Tab; threadId: string | null; newThread: boolean };

interface UiStore {
  app: AppState | null;
  route: Route;
  events: Record<string, { events: ThreadEvent[]; skipped: number }>;
  busy: string | null;
  error: string | null;
  filter: string;
  showArchived: boolean;
  go(route: Partial<Route>): void;
  openThread(id: string): void;
  setFilter(f: string): void;
  toggleArchived(): void;
  dismissError(): void;
  onHost(msg: HostMessage): void;
}

const saved = loadUiState<{ route: Route }>();
const initialRoute: Route = { tab: "threads", threadId: null, newThread: false, ...saved.route };

export const useStore = create<UiStore>((set, get) => ({
  app: null,
  route: initialRoute,
  events: {},
  busy: null,
  error: null,
  filter: "",
  showArchived: false,
  go(route) {
    const next = { ...get().route, ...route };
    if (route.tab && route.threadId === undefined) next.threadId = null;
    if (route.tab && route.newThread === undefined) next.newThread = false;
    saveUiState({ route: next });
    set({ route: next });
  },
  openThread(id) {
    get().go({ tab: "threads", threadId: id, newThread: false });
    send({ type: "loadEvents", id });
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
      case "events":
        set({ events: { ...get().events, [msg.threadId]: { events: msg.events, skipped: msg.skipped } } });
        return;
      case "busy":
        set({ busy: msg.busy ? (msg.label ?? "Working…") : null });
        return;
      case "error":
        set({ error: msg.message, busy: null });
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
