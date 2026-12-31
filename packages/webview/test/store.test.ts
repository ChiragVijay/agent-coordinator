import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type AppState, applyEvent, type ChatEvent, type HostMessage, TAKEN_BACK, type Thread, type ThreadEvent, type WebviewMessage } from "@agent-coordinator/core";
import { setDevHost } from "../src/host";
import { back, readSaved } from "../src/screen";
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
  place: "worktree",
  queued: null,
  askedBy: "user",
  said: null,
  worktreePath: `/wt/${id}`,
  branch: `ac/${id}`,
  baseBranch: "main", setup: null,
  agentSessionId: null,
  keptReason: null,
  discarded: false,
  usage: null,
  pendingApprovals: [],
  limited: null,
  resume: { auto: null, tries: 0 },
  note: null,
  model: null,
  markedDone: false,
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
  hear({ type: "appendEvents", threadId: "t1", events: [ev(1, "user-message", { text: "Run the tests", by: "user" })] });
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

it("does not pull someone back who left the New task page while it was working", () => {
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
  hear({ type: "events", threadId: "t1", events: [ev(1, "user-message", { text: "Hi", by: "user" })], skipped: 0 });
  hear({ type: "chat", events: [chat(1, "user-message", { text: "Hi" })] });
  hear(app([thread("t1")], "/b"));
  expect(store()).toMatchObject({ events: {}, chat: { events: [], loaded: false } });
});

it("keeps events that cross with the log, once each, also when a thread is opened again", () => {
  const [a, b, c, d] = [1, 2, 3, 4].map((n) => ev(n, "user-message", { text: `${n}`, by: "user" })) as [ThreadEvent, ThreadEvent, ThreadEvent, ThreadEvent];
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

it("shows the reply so far when the view opens in the middle of one, once", () => {
  const asked = chat(1, "user-message", { text: "Hi" });
  hear(app([]));
  // A token that arrives before the log would be a piece from the middle.
  hear({ type: "chatDelta", itemId: "a", text: "eads" });
  expect(store().chat.text).toEqual({});
  const open: HostMessage[] = [{ type: "chat", events: [asked] }, { type: "chatDelta", itemId: "a", text: "Three threads" }, { type: "chatActivity", text: "Reading" }];
  hear(...open);
  expect(store().chat).toMatchObject({ events: [asked], text: { a: "Three threads" }, activity: "Reading" });
  // Once it speaks again, it is done reading.
  hear({ type: "chatDelta", itemId: "a", text: " are" });
  expect(store().chat).toMatchObject({ text: { a: "Three threads are" }, activity: null });
  // The host sends all of it again when another view opens.
  hear(...open);
  expect(store().chat.text).toEqual({ a: "Three threads" });
  hear({ type: "chat", events: [] });
  expect(store().chat).toMatchObject({ events: [], text: {}, activity: null });
});

it("shows a thread's message so far when the view opens in the middle of one, once", () => {
  const delta = (itemId: string, text: string): HostMessage => ({ type: "delta", threadId: "t1", itemId, text });
  const said = ev(1, "agent-message", { itemId: "m", text: "All tests pass." });
  const live = () => store().live["t1"];
  // The host starts the message over for a page that has just opened, then goes on from there.
  hear(app([{ ...thread("t1"), status: "running" }]), delta("m", "All tests"), { type: "activity", threadId: "t1", text: "Reading" }, delta("m", " pass"));
  expect(live()).toEqual({ text: { m: "All tests pass" }, activity: null });
  // Opening the thread reads its log, which leaves the text alone.
  store().loadEvents("t1");
  hear({ type: "events", threadId: "t1", events: [], skipped: 0 });
  expect(live()?.text).toEqual({ m: "All tests pass" });
  // The finished message takes the place of its text, so it is never there twice.
  hear({ type: "appendEvents", threadId: "t1", events: [said] });
  expect(live()?.text).toEqual({});
  expect(store().events["t1"]?.events).toEqual([said]);
  hear(delta("n", "Next"), { type: "appendEvents", threadId: "t1", events: [said] });
  expect(live()?.text).toEqual({ n: "Next" });
});

it("does not offer a message again that went through while the sidebar was hidden", () => {
  const back = (said: string, typed = said) => {
    useStore.setState({ ...useStore.getInitialState(), drafts: { [CHAT_BOX]: typed, [threadBox("t1")]: typed }, unsure: { [CHAT_BOX]: "go on", [threadBox("t1")]: "go on" } }, true);
    hear({ type: "chat", events: [chat(1, "user-message", { text: said })] });
    hear({ type: "events", threadId: "t1", events: [ev(1, "user-message", { text: said, by: "user" })], skipped: 0 });
    expect(store().unsure).toEqual({});
    return store().drafts;
  };
  expect(back("go on")).toEqual({});
  expect(back("go on", "go on and then")).toEqual({ [CHAT_BOX]: "and then", [threadBox("t1")]: "and then" });
  // It never got there: it is still theirs to send.
  expect(back("before", "go on")).toEqual({ [CHAT_BOX]: "go on", [threadBox("t1")]: "go on" });
});

it("falls back to Home for state an older version saved", () => {
  const home = { screen: { at: "chat" }, drafts: {}, unsure: {} };
  for (const old of [undefined, null, "x", { route: "thread", threadId: "t1", tab: "threads" }, { screen: { at: "nowhere" }, drafts: [1] }, { screen: { at: "thread" } }]) {
    expect(readSaved(old)).toEqual(home);
  }
  expect(readSaved({ screen: { at: "settings", from: { at: "nowhere" } } })).toEqual(home);
  for (const screen of [{ at: "review", id: "t1" }, { at: "settings", from: { at: "thread", id: "t1", from: "chat" } }]) {
    const saved = { screen, drafts: { chat: "Hello" }, unsure: { chat: "Hello" } };
    expect(readSaved(saved)).toEqual(saved);
  }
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

it("goes back from Settings to where they were opened", () => {
  hear(app([thread("t1")]));
  store().go({ at: "thread", id: "t1", from: "chat" });
  hear({ type: "navigate", view: "settings" }, { type: "navigate", view: "settings" });
  expect(back(store().screen)).toEqual({ at: "thread", id: "t1", from: "chat" });
  // Going to and fro between two pages that open over others does not pile them up.
  const settings = store().screen;
  hear({ type: "navigate", view: "new-thread" });
  expect(back(store().screen)).toEqual(settings);
  hear({ type: "navigate", view: "settings" });
  expect(store().screen).toEqual(settings);
});

it("empties the box when a message that waited is passed on, also after the page was opened again", () => {
  hear(app([]));
  store().setDraft(CHAT_BOX, "And the docs");
  const news = chat(1, "threads-finished", { threads: [{ id: "t1", name: "One", status: "completed" }] });
  hear({ type: "appendChat", events: [news] });
  expect(store().app?.chat.running).toBe(true);
  expect(store().drafts[CHAT_BOX]).toBe("And the docs");
  // The end of one turn and the start of the next can come together.
  hear({ type: "appendChat", events: [chat(2, "turn-complete", { status: "completed", error: null }), chat(2, "user-message", { text: "And the docs" })] });
  expect(store().app?.chat.running).toBe(true);
  expect(store().drafts).toEqual({});
});

it("puts a message that was taken back into the box, before what is there already", () => {
  const waits = { text: "Write docs", by: "user" as const, after: null };
  hear(app([{ ...thread("t1"), queued: waits }]));
  const box = threadBox("t1");
  store().setDraft(box, "and tests");
  store().submit(box, "and tests", { type: "sendMessage", id: "t1", text: "and tests" });
  hear({ type: "appendEvents", threadId: "t1", events: [ev(1, "queued", TAKEN_BACK("t1", "user"))] });
  // Nothing was delivered: that is still on its way.
  expect(store().sending[box]).toBe("and tests");
  expect(store().app?.threads[0]).toMatchObject({ queued: null, takenBack: true });
  hear({ type: "takenBack", threadId: "t1", text: "Write docs" });
  expect(store().drafts[box]).toBe("Write docs\n\nand tests");
  hear({ type: "appendEvents", threadId: "t1", events: [ev(2, "user-message", { text: "and tests", by: "user" })] });
  expect(store().drafts[box]).toBe("Write docs");
});

it("empties the box when what was sent waits together with something from the coordinator", () => {
  hear(app([thread("t1")]));
  const box = threadBox("t1");
  const waits = (n: number, text: string) => ev(n, "queued", { text, by: "coordinator", after: null });
  store().setDraft(box, "go");
  store().submit(box, "go", { type: "sendMessage", id: "t1", text: "go" });
  hear({ type: "appendEvents", threadId: "t1", events: [waits(1, "Tests, then let's go")] });
  expect(store().sending[box]).toBe("go");
  hear({ type: "appendEvents", threadId: "t1", events: [waits(2, "Tests, then let's go\n\ngo")] });
  expect([store().sending, store().drafts]).toEqual([{}, {}]);
  // The page was built again before it heard of that.
  useStore.setState({ drafts: { [box]: "go" }, unsure: { [box]: "go" } });
  hear({ type: "events", threadId: "t1", events: [waits(1, "Tests"), waits(2, "Tests\n\ngo")], skipped: 0 });
  expect([store().unsure, store().drafts]).toEqual([{}, {}]);
});

it("shows once what was added to a queued message, also when the state that has it came first", () => {
  const adds = ev(2, "queued", { text: "Fix\n\nTest", by: "coordinator", after: null, added: "Test" });
  const queued = { text: "Fix", by: "user" as const, after: null };
  hear(app([{ ...thread("t1"), queued }]));
  hear({ type: "appendEvents", threadId: "t1", events: [adds] });
  expect(store().app?.threads[0]?.queued?.text).toBe("Fix\n\nTest");
  hear(app([{ ...thread("t1"), queued: { ...queued, text: "Fix\n\nTest" }, updatedAt: ts(2) }]));
  hear({ type: "appendEvents", threadId: "t1", events: [adds] });
  expect(store().app?.threads[0]?.queued?.text).toBe("Fix\n\nTest");
  // Nor does the message sent before that take it away again.
  hear({ type: "appendEvents", threadId: "t1", events: [ev(1, "user-message", { text: "Go", by: "user" }), adds] });
  expect(store().app?.threads[0]?.queued?.text).toBe("Fix\n\nTest");
});

it("takes only what was sent out of a box that has text taken back in front of it", () => {
  hear(app([thread("t1")]));
  const box = threadBox("t1");
  store().submit(box, "Fix", { type: "sendMessage", id: "t1", text: "Fix" });
  store().setDraft(box, "Fix the bug\n\nFix\n");
  hear({ type: "appendEvents", threadId: "t1", events: [ev(1, "user-message", { text: "Fix", by: "user" })] });
  expect(store().drafts[box]).toBe("Fix the bug");
});

it("does not bring the first message of a task back twice", () => {
  hear(app([{ ...thread("t2"), queued: { text: "Write docs", by: "user", after: null } }]));
  useStore.setState({ firstTask: { id: "t2", text: "Write docs" } });
  // It still waits, so nothing is lost.
  hear({ type: "error", message: "No." });
  expect(store().drafts[threadBox("t2")]).toBeUndefined();
  hear({ type: "takenBack", threadId: "t2", text: "Write docs" });
  expect(store().drafts[threadBox("t2")]).toBe("Write docs");

  useStore.setState({ firstTask: { id: "t1", text: "Write docs" } });
  hear({ type: "takenBack", threadId: "t1", text: "Write docs" }, { type: "error", message: "No." });
  expect(store().drafts[threadBox("t1")]).toBe("Write docs");
});
