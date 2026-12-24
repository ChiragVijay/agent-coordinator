import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type AppState, applyEvent, type ChatEvent, type HostMessage, type Thread, type ThreadEvent, type WebviewMessage } from "@agent-coordinator/core";
import { setDevHost } from "../src/host";
import { readSaved } from "../src/screen";
import { catchUp, CHAT_BOX, TASK_BOX, threadBox, useStore, withNew } from "../src/store";

let sent: WebviewMessage[] = [];
const store = () => useStore.getState();
const hear = (...msgs: HostMessage[]) => msgs.forEach((m) => store().onHost(m));

beforeEach(() => {
  sent = [];
  setDevHost((m) => void sent.push(m));
  useStore.setState(useStore.getInitialState(), true);
});
afterEach(() => vi.unstubAllGlobals());

const ts = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();
const ev = <T extends ThreadEvent["type"]>(n: number, type: T, payload: Extract<ThreadEvent, { type: T }>["payload"]) =>
  ({ v: 1, ts: ts(n), threadId: "t1", type, payload }) as ThreadEvent;
const chat = <T extends ChatEvent["type"]>(n: number, type: T, payload: Extract<ChatEvent, { type: T }>["payload"]) =>
  ({ v: 1, ts: ts(n), type, payload }) as ChatEvent;

const thread = (id: string): Thread => ({
  id,
  name: id,
  agent: "codex",
  status: "idle",
  worktreePath: `/wt/${id}`,
  branch: `ac/${id}`,
  baseBranch: "main",
  agentSessionId: null,
  keptReason: null,
  discarded: false,
  usage: null,
  pendingApprovals: [],
  note: null,
  merged: null,
  createdAt: ts(0),
  updatedAt: ts(0),
});
const app = (threads: Thread[], root = "/a"): HostMessage => ({
  type: "state",
  state: {
    project: { name: "p", storageMode: "extension", root, worktrees: null },
    threads,
    stats: {},
    elsewhere: [],
    chat: { running: false, elsewhere: false },
  } as unknown as AppState,
});

it("keeps what was typed until the message is in the log, and what was typed after it", () => {
  hear(app([thread("t1")]));
  const box = threadBox("t1");
  store().setDraft(box, "Run the tests");
  store().submit(box, "Run the tests", { type: "sendMessage", id: "t1", text: "Run the tests" });
  expect(store().drafts[box]).toBe("Run the tests");
  store().setDraft(box, "Run the tests\nand then lint");
  hear({ type: "appendEvents", threadId: "t1", events: [ev(1, "user-message", { text: "Run the tests" })] });
  expect(store().drafts[box]).toBe("and then lint");
  expect(store().sending).toEqual({});
});

it("keeps what was typed when the message is refused", () => {
  store().setDraft(CHAT_BOX, "Hello");
  store().submit(CHAT_BOX, "Hello", { type: "askCoordinator", text: "Hello" });
  hear({ type: "error", message: "No." });
  expect(store()).toMatchObject({ drafts: { [CHAT_BOX]: "Hello" }, sending: {}, error: "No." });
});

it("hands a new thread's task back when the thread is made but the message is not delivered", () => {
  hear(app([]));
  store().go({ at: "new-thread" });
  store().setDraft(TASK_BOX, "Fix it");
  store().submit(TASK_BOX, "Fix it", { type: "createThread", agent: "codex", task: "Fix it" });
  hear({ type: "openThread", id: "t1" });
  expect(store()).toMatchObject({ screen: { at: "thread", id: "t1" }, drafts: {} });
  hear({ type: "error", message: "Codex did not start." });
  expect(store().drafts).toEqual({ [threadBox("t1")]: "Fix it" });
});

it("does not pull someone back who left the New thread page while it was working", () => {
  store().go({ at: "new-thread" });
  store().submit(TASK_BOX, "Fix it", { type: "createThread", agent: "codex", task: "Fix it" });
  store().go({ at: "memory" });
  hear({ type: "openThread", id: "t1" });
  expect(store().screen).toEqual({ at: "memory" });
});

it("stays on a thread that was just created when an older state arrives", () => {
  hear(app([]), { type: "openThread", id: "t1" }, app([]));
  expect(store().screen).toEqual({ at: "thread", id: "t1" });
  hear(app([thread("t1")]));
  expect(store().screen).toEqual({ at: "thread", id: "t1" });
  hear(app([]));
  expect(store().screen).toEqual({ at: "threads" });
});

it("drops what it knew when the window opens another project", () => {
  hear(app([thread("t1")]));
  store().loadEvents("t1");
  hear({ type: "events", threadId: "t1", events: [ev(1, "user-message", { text: "Hi" })], skipped: 0 });
  hear({ type: "chat", events: [chat(1, "user-message", { text: "Hi" })] });
  hear(app([thread("t1")], "/b"));
  expect(store()).toMatchObject({ events: {}, chat: { events: [], loaded: false } });
});

it("keeps events that cross with the log, once each, also when a thread is opened again", () => {
  const [a, b, c, d] = [1, 2, 3, 4].map((n) => ev(n, "user-message", { text: `${n}` })) as [ThreadEvent, ThreadEvent, ThreadEvent, ThreadEvent];
  hear(app([thread("t1")]));
  const log = () => store().events["t1"]?.events;
  // Not open yet, so nothing is collected.
  hear({ type: "appendEvents", threadId: "t1", events: [a] });
  expect(log()).toBeUndefined();
  store().loadEvents("t1");
  hear({ type: "appendEvents", threadId: "t1", events: [b] }, { type: "events", threadId: "t1", events: [a, b], skipped: 0 });
  expect(log()).toEqual([a, b]);
  store().loadEvents("t1");
  hear({ type: "appendEvents", threadId: "t1", events: [c, d] }, { type: "events", threadId: "t1", events: [a, b, c], skipped: 0 });
  expect(log()).toEqual([a, b, c, d]);
});

it("tells two equal events apart by their time", () => {
  const again = [ev(1, "status-changed", { status: "archived" }), ev(2, "status-changed", { status: "archived" })];
  expect(withNew([], again)).toEqual(again);
  expect(catchUp(again, again)).toEqual(again);
});

it("shows an approval at once, without waiting for the next state", () => {
  hear(app([thread("t1")]));
  const asked = ev(2, "approval-request", { requestId: "r1", kind: "command", title: "ls", cwd: null, reason: null });
  hear({ type: "appendEvents", threadId: "t1", events: [asked] });
  expect(store().app?.threads[0]).toEqual(applyEvent(thread("t1"), asked));
  expect(store().app?.threads[0]?.status).toBe("awaiting-approval");
});

it("shows no half reply when the view opens in the middle of one", () => {
  hear(app([]), { type: "chat", events: [chat(1, "user-message", { text: "Hi" })] });
  hear({ type: "chatDelta", itemId: "a", text: '"suggestions": [' });
  expect(store().chat.text).toEqual({});
  hear({ type: "appendChat", events: [chat(2, "turn-complete", { status: "completed", error: null }), chat(3, "user-message", { text: "And?" })] });
  hear({ type: "chatDelta", itemId: "b", text: "Well" });
  expect(store().chat.text).toEqual({ b: "Well" });
});

it("keeps the reply so far when the chat is read again, and drops it with a new chat", () => {
  const asked = chat(1, "user-message", { text: "Hi" });
  hear(app([]), { type: "chat", events: [] }, { type: "appendChat", events: [asked] }, { type: "chatDelta", itemId: "a", text: "Three" });
  hear({ type: "chat", events: [asked] });
  expect(store().chat).toMatchObject({ events: [asked], text: { a: "Three" } });
  hear({ type: "chat", events: [] });
  expect(store().chat).toMatchObject({ events: [], text: {}, activity: null });
});

it("falls back to the chat for state an older version saved", () => {
  const home = { screen: { at: "chat" }, drafts: {} };
  for (const old of [undefined, null, "x", { route: "thread", threadId: "t1", tab: "threads" }, { screen: { at: "nowhere" }, drafts: [1] }, { screen: { at: "thread" } }]) {
    expect(readSaved(old)).toEqual(home);
  }
  const saved = { screen: { at: "review", id: "t1" }, drafts: { chat: "Hello" } };
  expect(readSaved(saved)).toEqual(saved);
});

it("comes back to the same screen and text after VS Code throws the page away", async () => {
  let kept: unknown;
  vi.stubGlobal("acquireVsCodeApi", () => ({ postMessage: () => undefined, getState: () => kept, setState: (s: unknown) => (kept = structuredClone(s)) }));
  const reopen = async () => {
    vi.resetModules();
    return (await import("../src/store")).useStore;
  };
  const first = await reopen();
  first.getState().go({ at: "new-thread" });
  first.getState().setDraft(TASK_BOX, "Fix it");
  const second = (await reopen()).getState();
  expect(second.screen).toEqual({ at: "new-thread" });
  expect(second.drafts).toEqual({ [TASK_BOX]: "Fix it" });
});
