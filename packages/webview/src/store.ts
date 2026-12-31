import { create } from "zustand";
import {
  applyEvent,
  type AppState,
  type ChatEvent,
  type CleanupCandidate,
  type HostMessage,
  type MergeCheck,
  type MergeResult,
  type ModelChoice,
  type Place,
  type Settings,
  type Setup,
  startsTurn,
  type Thread,
  type ThreadDiff,
  type ThreadEvent,
  type WebviewMessage,
} from "@agent-coordinator/core";
import { loadUiState, saveUiState, send } from "./host";
import { back, over, readSaved, type Screen, taskOf } from "./screen";

export interface Notice {
  text: string;
  undo?: WebviewMessage;
}

/** What an agent is doing right now: streamed text not yet stored, and its current step. */
export interface Live {
  text: Record<string, string>;
  activity: string | null;
}

/** An event log this view keeps up to date. `loaded` is false while the host is still reading it. */
interface Log<E> {
  events: E[];
  loaded: boolean;
}

type Chat = Log<ChatEvent> & Live;

/** Nothing streamed yet, in a thread this view has not heard from. */
const QUIET: Live = { text: {}, activity: null };

/** The text boxes whose contents are kept, by key (see `drafts`). */
export const CHAT_BOX = "chat";
export const TASK_BOX = "new-thread";
export const FILTER_BOX = "filter";
export const threadBox = (id: string) => `thread:${id}`;
export const mergeBox = (id: string) => `merge:${id}`;
export const sectionBox = (heading: string) => `memory:${heading}`;

interface UiStore {
  app: AppState | null;
  screen: Screen;
  drafts: Record<string, string>;
  /** Messages handed to the host that have not shown up in their log yet, by box. */
  sending: Record<string, string>;
  /** The same, from before VS Code last threw this page away: whether they went through shows once their log is here. */
  unsure: Record<string, string>;
  /** The task a thread was just created with, until it is delivered as that thread's first message. */
  firstTask: { id: string; text: string } | null;
  /** The model and the place picked on the New task page, for that one thread. */
  newModel: ModelChoice | null;
  newPlace: Place;
  events: Record<string, Log<ThreadEvent> & { skipped: number }>;
  /** When this page opens in the middle of a message, the host starts that message over. */
  live: Record<string, Live>;
  chat: Chat;
  diffs: Record<string, { diff: ThreadDiff | null; error: string | null }>;
  preflight: Record<string, { checks: MergeCheck[]; message: string }>;
  /** How merges went that went through. One that failed is in the state, as `mergeFailed`. */
  mergeResults: Record<string, Extract<MergeResult, { ok: true }>>;
  cleanup: CleanupCandidate[] | null;
  /** How new worktrees are set up, once a page has asked. */
  setup: { setup: Setup; suggested: Setup; answered: boolean } | null;
  busy: string | null;
  error: string | null;
  /** Good news about something that is not on this page any more, and what takes it back. */
  notice: Notice | null;
  /** Counts errors, so the same message twice still reads as a new error. */
  errorSeq: number;
  showArchived: boolean;
  go(screen: Screen): void;
  /** Asks the host for something that needs no answer but this notice. */
  act(msg: WebviewMessage, notice: Notice): void;
  loadEvents(id: string): void;
  loadChat(): void;
  setDraft(box: string, text: string): void;
  /** Empties a box whose text has been dealt with. */
  clearBox(box: string): void;
  /** Hands a box's text to the host. It stays in the box until its log shows it, so a refusal loses nothing. */
  submit(box: string, text: string, msg: WebviewMessage): void;
  /** Forgets the last merge checks and outcome, so the merge sheet waits for fresh ones. */
  startMerge(id: string): void;
  toggleArchived(): void;
  /** Saves settings, and shows them at once: the host's answer takes a moment. */
  saveSettings(settings: Partial<Settings>): void;
  dismissError(): void;
  dismissNotice(): void;
  onHost(msg: HostMessage): void;
}

/** Everything that belongs to one project; dropped when the window opens another. */
const emptyProject = () => ({
  events: {},
  live: {},
  chat: { events: [], loaded: false, text: {}, activity: null },
  diffs: {},
  preflight: {},
  mergeResults: {},
  cleanup: null,
  setup: null,
});

export const useStore = create<UiStore>((set, get) => ({
  app: null,
  ...readSaved(loadUiState()),
  sending: {},
  firstTask: null,
  newModel: null,
  newPlace: "auto",
  ...emptyProject(),
  busy: null,
  error: null,
  notice: null,
  errorSeq: 0,
  showArchived: false,
  go: (screen) => set({ screen, error: null, notice: null }),
  act(msg, notice) {
    set({ error: null, notice });
    send(msg);
  },
  loadEvents(id) {
    const { events } = get();
    // The entry is made before the log arrives, to catch events that cross with it.
    if (!events[id]) set({ events: { ...events, [id]: { events: [], loaded: false, skipped: 0 } } });
    send({ type: "loadEvents", id });
  },
  loadChat: () => send({ type: "loadChat" }),
  setDraft: (box, text) => set({ drafts: { ...get().drafts, [box]: text } }),
  clearBox: (box) => set({ drafts: without(get().drafts, box), sending: without(get().sending, box) }),
  submit(box, text, msg) {
    set({ sending: { ...get().sending, [box]: text }, error: null });
    send(msg);
  },
  startMerge(id) {
    set({ preflight: without(get().preflight, id), mergeResults: without(get().mergeResults, id) });
    send({ type: "mergePreflight", id });
  },
  toggleArchived: () => set({ showArchived: !get().showArchived }),
  saveSettings(settings) {
    const { app } = get();
    if (app) set({ app: { ...app, settings: { ...app.settings, ...settings } } });
    send({ type: "saveSettings", settings });
  },
  dismissError: () => set({ error: null }),
  dismissNotice: () => set({ notice: null }),
  onHost(msg) {
    const s = get();
    switch (msg.type) {
      case "state": {
        const had = s.app;
        set({ app: msg.state });
        if (had && had.project?.root !== msg.state.project?.root) set(emptyProject());
        const { screen } = s;
        if ("id" in screen && !msg.state.threads.some((t) => t.id === screen.id)) {
          // Leave a thread that is gone. One the last state did not have either was only just
          // created: the state that lists it is on its way.
          if (!had || had.threads.some((t) => t.id === screen.id)) set({ screen: back(taskOf(screen)) });
        }
        return;
      }
      case "events": {
        const events = catchUp(msg.events, s.events[msg.threadId]?.events ?? []);
        set({ events: { ...s.events, [msg.threadId]: { events, loaded: true, skipped: msg.skipped } } });
        const said = events.findLast((e) => says(e, s.unsure[threadBox(msg.threadId)]));
        set(wentThrough(get(), threadBox(msg.threadId), said && "text" in said.payload ? said.payload.text : ""));
        return;
      }
      case "appendEvents": {
        const id = msg.threadId;
        const log = s.events[id];
        set({
          app: s.app && {
            ...s.app,
            // The next state says the same, a moment later; until then the ring, the buttons and
            // the approval cards would lag behind the log.
            threads: s.app.threads.map((t) => (t.id === id ? msg.events.reduce((x, e) => (hasAlready(t, e) ? x : (applyEvent(x, e) ?? x)), t) : t)),
          },
          // A log nobody has opened is not collected: opening the thread reads all of it.
          ...(log && { events: { ...s.events, [id]: { ...log, events: withNew(log.events, msg.events) } } }),
          live: { ...s.live, [id]: settle(s.live[id] ?? QUIET, msg.events) },
        });
        // One that waits for its copy to be set up is safe in the log too. An empty one was taken back.
        const asked = msg.events.find((e) => says(e, s.sending[threadBox(id)]) && !(e.type === "queued" && !e.payload.text));
        // Its first message is in the log from the start, and waits there for as long as the setup needs the user.
        if (s.firstTask?.id === id && msg.events.some((e) => e.type === "setup")) set({ firstTask: null });
        if (asked && "text" in asked.payload) {
          if (s.firstTask?.id === id) set({ firstTask: null });
          set(delivered(get(), threadBox(id), asked.payload.text));
        }
        return;
      }
      case "delta":
        set({ live: { ...s.live, [msg.threadId]: spoken(s.live[msg.threadId] ?? QUIET, msg) } });
        return;
      case "activity": {
        set({ live: { ...s.live, [msg.threadId]: { ...(s.live[msg.threadId] ?? QUIET), activity: msg.text } } });
        return;
      }
      case "chat": {
        // Before the first load, events that crossed with it are kept; after it, this is all there is.
        const events = s.chat.loaded ? msg.events : catchUp(msg.events, s.chat.events);
        // The host follows this with all of the reply that has streamed so far, so start from none.
        set({ chat: { events, loaded: true, text: {}, activity: null } });
        set(wentThrough(get(), CHAT_BOX, events.findLast((e) => e.type === "user-message")?.payload.text ?? ""));
        return;
      }
      case "appendChat": {
        const asked = msg.events.find((e) => e.type === "user-message");
        const turn = msg.events.findLast((e) => startsTurn(e) || e.type === "turn-complete");
        set({
          app: s.app && turn ? { ...s.app, chat: { ...s.app.chat, running: turn.type !== "turn-complete" } } : s.app,
          chat: { ...settle(s.chat, msg.events), events: withNew(s.chat.events, msg.events) },
        });
        if (asked) set(delivered(get(), CHAT_BOX, asked.payload.text));
        return;
      }
      case "chatDelta":
        // Before the log is here this would be a piece from the middle; all of it comes after the log.
        if (s.chat.loaded) set({ chat: { ...s.chat, ...spoken(s.chat, msg) } });
        return;
      case "chatActivity":
        set({ chat: { ...s.chat, activity: msg.text } });
        return;
      case "diff":
        set({ diffs: { ...s.diffs, [msg.threadId]: { diff: msg.diff, error: msg.error } } });
        return;
      case "mergePreflight":
        set({ preflight: { ...s.preflight, [msg.threadId]: { checks: msg.checks, message: msg.message } } });
        return;
      case "mergeResult":
        if (msg.result.ok) {
          set({
            mergeResults: { ...s.mergeResults, [msg.threadId]: msg.result },
            drafts: without(s.drafts, mergeBox(msg.threadId)),
          });
          // Nothing is left to do or to see here, so go back to where the review was opened.
          const { screen } = s;
          const done = msg.result.archived && msg.result.worktreeRemoved;
          const task = s.app?.threads.find((t) => t.id === msg.threadId);
          if (done && task && screen.at === "review" && screen.id === task.id) {
            s.go({ at: screen.from ?? "threads" });
            set({ notice: { text: `Merged ${task.name} into ${msg.result.into} as ${msg.result.commit.slice(0, 7)}.` } });
          }
        }
        return;
      case "takenBack": {
        const box = threadBox(msg.threadId);
        const draft = (s.drafts[box] ?? "").trimStart();
        set({
          drafts: { ...s.drafts, [box]: draft ? `${msg.text}\n\n${draft}` : msg.text },
          // It is in the box now, so an error does not have to bring it back.
          firstTask: s.firstTask?.id === msg.threadId ? null : s.firstTask,
        });
        return;
      }
      case "cleanup":
        set({ cleanup: msg.candidates });
        return;
      case "setup":
        set({ setup: { setup: msg.setup, suggested: msg.suggested, answered: msg.answered } });
        return;
      case "openCleanup":
        s.go(over("cleanup", s.screen));
        return;
      case "busy":
        set({ busy: msg.busy ? (msg.label ?? "Working…") : null });
        return;
      case "error": {
        // Whatever was being sent is still in its box. A new thread's task has lost its box, so
        // it moves to the thread's own. One that still waits is not lost.
        const waits = s.app?.threads.some((t) => t.id === s.firstTask?.id && t.queued);
        const lost = s.firstTask && !waits && !s.events[s.firstTask.id]?.events.some((e) => e.type === "user-message") ? s.firstTask : null;
        set({
          error: msg.message,
          notice: null,
          errorSeq: s.errorSeq + 1,
          busy: null,
          sending: {},
          unsure: {},
          firstTask: null,
          drafts: lost ? { ...s.drafts, [threadBox(lost.id)]: lost.text } : s.drafts,
          // If it was the chat that failed to load, its box still has to work.
          chat: { ...s.chat, loaded: true },
        });
        return;
      }
      case "openThread": {
        const text = s.sending[TASK_BOX];
        if (text !== undefined) {
          set({
            firstTask: { id: msg.id, text },
            newModel: null,
            newPlace: "auto",
            sending: without(s.sending, TASK_BOX),
            drafts: without(s.drafts, TASK_BOX),
          });
          // They have moved on while it was being created: do not pull them back.
          if (s.screen.at !== "new-thread") return;
        }
        const home = s.screen.at === "new-thread" && s.screen.from?.at === "chat";
        s.go({ at: msg.review ? "review" : "thread", id: msg.id, ...(home && { from: "chat" as const }) });
        return;
      }
      case "navigate":
        // The user asked for this page from outside it. When VS Code had to build it for that, it
        // gives it no focus: it tried before there was anything to give it to.
        window.focus();
        s.go(msg.view === "settings" || msg.view === "new-thread" ? over(msg.view, s.screen) : { at: msg.view });
        return;
    }
  },
}));

// VS Code throws the page away when the sidebar is hidden; this is what it gets back.
useStore.subscribe((s, before) => {
  if (s.screen === before.screen && s.drafts === before.drafts && s.sending === before.sending && s.unsure === before.unsure) return;
  saveUiState({ screen: s.screen, drafts: s.drafts, unsure: { ...s.unsure, ...s.sending } });
});

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  const { [key]: _gone, ...rest } = record;
  return rest;
}

/** More of a message. An agent that is speaking has finished what it was doing before. */
function spoken(live: Live, more: { itemId: string; text: string }): Live {
  return { text: { ...live.text, [more.itemId]: (live.text[more.itemId] ?? "") + more.text }, activity: null };
}

/** The state came first, and has what this adds to the queued message: added again, it would stand there twice. */
const hasAlready = (t: Thread, e: ThreadEvent): boolean => e.type === "queued" && e.payload.added !== undefined && e.ts <= t.updatedAt;

/** The event has what the user said. A queued message with something from the coordinator counts as the coordinator's, and ends with what the user `sent`. */
function says(e: ThreadEvent, sent: string | undefined): boolean {
  if (e.type !== "queued") return e.type === "user-message";
  return e.payload.by === "user" || (sent !== undefined && (e.payload.text === sent || e.payload.text.endsWith(`\n\n${sent}`)));
}

/** A sent message showed up in its log, so it leaves its box. Anything typed after it stays. */
function delivered(s: UiStore, box: string, text: string): Partial<UiStore> {
  const draft = (s.drafts[box] ?? "").trimStart();
  // The page may have been opened again since it was sent, and know only what is in the box.
  const sent = s.sending[box] ?? (draft.trimEnd() === text ? text : undefined);
  if (sent === undefined) return {};
  // What was taken back meanwhile stands before it.
  const after = `\n\n${sent}`;
  const all = draft.trimEnd();
  const rest = all.endsWith(after) ? all.slice(0, -after.length) : draft.startsWith(sent) ? draft.slice(sent.length).trimStart() : draft;
  return { sending: without(s.sending, box), drafts: rest ? { ...s.drafts, [box]: rest } : without(s.drafts, box) };
}

/** What was sent from a box before this page was built again leaves it when it is the last thing the user said in the log. */
function wentThrough(s: UiStore, box: string, said: string): Partial<UiStore> {
  const text = s.unsure[box];
  if (text === undefined) return {};
  const through = said.trim().endsWith(text.trim()) && s.sending[box] === undefined;
  return { ...(through && delivered({ ...s, sending: { ...s.sending, [box]: text } }, box, text)), unsure: without(s.unsure, box) };
}

/** Streamed text gives way to the stored message once it arrives, and nothing streams after a turn. */
function settle<L extends Live>(live: L, events: readonly (ThreadEvent | ChatEvent)[]): L {
  if (events.some((e) => e.type === "turn-complete")) return { ...live, text: {}, activity: null };
  let { text } = live;
  for (const e of events) if (e.type === "agent-message") text = without(text, e.payload.itemId);
  return { ...live, text };
}

/**
 * Adds the events from `more` that `log` does not end with already. The host can send an event
 * both in a log and on its own, when the two cross; it is only ever at the end.
 */
export function withNew<E>(log: readonly E[], more: readonly E[]): E[] {
  const tail = new Set(log.slice(-Math.max(more.length, 1) * 2).map((e) => JSON.stringify(e)));
  return [...log, ...more.filter((e) => !tail.has(JSON.stringify(e)))];
}

/** A log as the host read it, plus what arrived on its own while it was reading. */
export function catchUp<E extends { ts: string }>(read: readonly E[], have: readonly E[]): E[] {
  const end = read.at(-1)?.ts ?? "";
  return withNew(read, have.filter((e) => e.ts >= end));
}
