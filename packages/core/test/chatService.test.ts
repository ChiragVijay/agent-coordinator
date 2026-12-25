import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentStatus, ChatEvent, Suggestion } from "../src/index";
import {
  type AgentAdapter,
  type AgentSession,
  type ChatHooks,
  ChatService,
  openWorkspace,
  type SessionListener,
  type StartOptions,
  TurnLeases,
} from "../src/node/index";
import { tempDir, tempRepo } from "./helpers";

const READY: AgentStatus = { agent: "codex", state: "ready", path: "/codex", version: "1", account: null, fix: null, message: null, models: null };
const block = (value: unknown) => `\n\n\`\`\`coordinator\n${JSON.stringify(value)}\n\`\`\``;

/** A session the test plays the agent in. */
class FakeSession implements AgentSession {
  readonly sent: string[] = [];
  readonly answers: [string, string][] = [];
  disposed = false;
  interrupts = 0;
  constructor(
    readonly sessionId: string,
    readonly resumed: boolean,
    readonly options: StartOptions,
    private readonly agent: FakeAgent,
  ) {}
  get listener(): SessionListener {
    return this.options.listener;
  }
  async send(text: string): Promise<void> {
    this.sent.push(text);
    await this.agent.onSend(this, text);
  }
  respond(id: string, decision: string): boolean {
    this.answers.push([id, decision]);
    return true;
  }
  async interrupt(): Promise<void> {
    this.interrupts++;
    if (this.agent.listens) this.end("interrupted");
  }
  async dispose(): Promise<void> {
    await this.agent.onDispose();
    this.disposed = true;
  }
  emit(type: AgentEvent["type"], payload: unknown): void {
    this.listener.event({ type, payload } as AgentEvent);
  }
  say(text: string, itemId = `m${this.sent.length}`): void {
    for (const part of text.match(/[\s\S]{1,20}/g) ?? []) this.listener.delta(itemId, part);
    this.emit("agent-message", { itemId, text });
  }
  end(status: "completed" | "interrupted" | "failed" = "completed", error: string | null = null): void {
    this.emit("turn-complete", { turnId: "t", status, error });
  }
  /** What the process does when it dies: tells of the turn, then closes. */
  die(during = true): void {
    if (during) this.end("failed", "Codex stopped (exit 3).");
    this.listener.closed();
  }
}

class FakeAgent implements AgentAdapter {
  readonly id = "codex" as const;
  status = READY;
  listens = true;
  /** Session ids the agent no longer has a record of. */
  forgotten = new Set<string>();
  sessions: FakeSession[] = [];
  onStart: (o: StartOptions) => Promise<void> = async () => undefined;
  onSend: (s: FakeSession, text: string) => void | Promise<void> = (s) => {
    s.say("Hello.");
    s.end();
  };
  onDispose: () => Promise<void> = async () => undefined;
  private static n = 0;
  detect = async () => this.status;
  async start(o: StartOptions): Promise<AgentSession> {
    await this.onStart(o);
    const resumed = o.resumeSessionId !== null && !this.forgotten.has(o.resumeSessionId);
    const s = new FakeSession(resumed ? o.resumeSessionId! : `ses-${++FakeAgent.n}`, resumed, o, this);
    this.sessions.push(s);
    return s;
  }
  get last(): FakeSession {
    return this.sessions.at(-1)!;
  }
}

/** One VS Code window on a project. Two windows can share a `root`. */
async function windowOn(root: string, repo: string | null, agent = new FakeAgent(), name = "one", stopGraceMs = 5_000) {
  const ws = await openWorkspace({ root, mode: "extension", name: "app", repoRoot: repo, window: name, ...(repo ? { worktreeRoot: `${repo}.worktrees` } : {}) });
  const heard: ChatEvent[] = [];
  const seen = { deltas: "", replaced: 0, activity: [] as (string | null)[], failed: [] as unknown[], logged: [] as string[], messages: [] as [string, string][] };
  const hooks: ChatHooks = {
    changed: (events) => void heard.push(...events),
    replaced: (events) => {
      heard.splice(0, heard.length, ...events);
      seen.replaced++;
    },
    delta: (_id, text) => void (seen.deltas += text),
    activity: (text) => void seen.activity.push(text),
    state: () => undefined,
    createThread: async (n) => (await ws.threads!.create({ name: n, agent: "codex" })).id,
    messageThread: async (id, text) => void seen.messages.push([id, text]),
    changesOf: () => null,
    failed: (err) => void seen.failed.push(err),
    log: (l) => void seen.logged.push(l),
  };
  const chat = new ChatService(ws, { cwd: repo ?? root, agent, hooks, window: name, stopGraceMs });
  await chat.sync();
  const until = async (test: () => boolean | Promise<boolean>) => {
    for (let i = 0; !(await test()); i++) {
      if (i > 400) throw new Error(`never happened; the log: ${JSON.stringify(heard.map((e) => [e.type, e.payload]))}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  /** Until the turn is over and its end was heard of, which comes just after. */
  const idle = () =>
    until(async () => heard.filter((e) => e.type === "user-message" || e.type === "turn-complete").at(-1)?.type === "turn-complete" && !chat.state().running);
  const file = path.join(root, "chat.jsonl");
  return { ws, chat, agent, hooks, heard, seen, until, idle, file, types: () => heard.map((e) => e.type) };
}
const open = async (repo: string | null = null) => windowOn(tempDir("ac-store-"), repo);

const line = (type: ChatEvent["type"], payload: unknown) => `${JSON.stringify({ v: 1, ts: "2026-01-01T00:00:00.000Z", type, payload })}\n`;
const lastOf = <T extends ChatEvent["type"]>(events: ChatEvent[], type: T) =>
  events.filter((e): e is Extract<ChatEvent, { type: T }> => e.type === type).at(-1)!;
const suggestions = (events: ChatEvent[]): Suggestion[] => events.flatMap((e) => (e.type === "agent-message" ? e.payload.suggestions : []));

describe("asking the coordinator", () => {
  it("streams the answer, and keeps what the user typed and no more", async () => {
    const w = await open();
    await w.chat.ask("What is everyone working on?");
    await w.idle();
    expect(w.types()).toEqual(["user-message", "session-started", "agent-message", "turn-complete"]);
    expect(w.seen.deltas).toBe("Hello.");
    expect(readFileSync(w.file, "utf8")).toContain('"text":"What is everyone working on?"');
    expect(readFileSync(w.file, "utf8")).not.toContain("<project>");
    expect(w.agent.last.sent[0]).toMatch(/^<project>[\s\S]*<\/project>\n\nWhat is everyone working on\?$/);
    expect(w.seen.failed).toEqual([]);
  });

  it("keeps how full the conversation is", async () => {
    const w = await open();
    const tokens = { input: 90, cachedInput: 0, output: 10, reasoningOutput: 0, total: 100 };
    const usage = { lastTurn: tokens, total: tokens, contextTokens: 100, contextWindow: 200 };
    w.agent.onSend = (s) => {
      s.say("Hello.");
      s.emit("usage", { turnId: "t", usage });
      s.end();
    };
    await w.chat.ask("Hi");
    await w.idle();
    expect(w.types()).toEqual(["user-message", "session-started", "agent-message", "usage", "turn-complete"]);
    expect(lastOf(w.heard, "usage").payload).toEqual({ usage });
  });

  it("runs an agent that may only read, in the repository, and knows the memory as it is now", async () => {
    const repo = tempRepo();
    const w = await windowOn(tempDir("ac-store-"), repo);
    await w.ws.memory.writeSection("Goals", "- Ship the parser", "user");
    await w.chat.ask("hi");
    await w.idle();
    const { options } = w.agent.last;
    expect(options).toMatchObject({ cwd: repo, readOnly: true, resumeSessionId: null });
    expect(await options.instructions!()).toContain("- Ship the parser");
    await w.ws.memory.writeSection("Goals", "- Ship the lexer", "user");
    expect(await options.instructions!()).toContain("- Ship the lexer");
    // An agent that asks for more all the same is told no rather than left waiting.
    w.agent.onSend = (s) => s.emit("approval-request", { requestId: "r1", kind: "command", title: "rm", cwd: null, reason: null });
    await w.chat.ask("again");
    expect(w.agent.last.answers).toEqual([["r1", "deny"]]);
  });

  it("shows the coordinator every thread with the last thing its agent said", async () => {
    const w = await open(tempRepo());
    const t = await w.ws.threads!.create({ name: "Fix login", agent: "codex" });
    await w.ws.threads!.record(t.id, [{ type: "agent-message", payload: { itemId: "1", text: "The form\nposts twice." } }]);
    await w.chat.ask("status?");
    await w.idle();
    expect(w.agent.last.sent[0]).toContain('{"id":"fix-login","name":"Fix login","status":"idle","branch":"ac/fix-login","lastSaid":"The form posts twice."}');
  });

  it("refuses when the agent is missing or signed out, says what to do, and writes nothing", async () => {
    const w = await open();
    w.agent.status = { ...READY, state: "signed-out", fix: "codex login", message: "Codex isn't signed in." };
    await expect(w.chat.ask("hello?")).rejects.toThrow('Codex isn\'t signed in. Run "codex login" in a terminal, then send your message again.');
    expect(existsSync(w.file)).toBe(false);
    expect(w.chat.state()).toEqual({ running: false, elsewhere: false, previous: false });
    w.agent.status = READY;
    await w.chat.ask("hello?");
    await w.idle();
    expect(w.types()).toContain("agent-message");
  });

  it("ends the turn with the reason when the agent will not start", async () => {
    const w = await open();
    w.agent.onStart = async () => {
      throw new Error("Codex did not start: no such file");
    };
    await w.chat.ask("hello?");
    expect(w.types()).toEqual(["user-message", "turn-complete"]);
    expect(lastOf(w.heard, "turn-complete").payload).toEqual({ status: "failed", error: "Codex did not start: no such file" });
    // The next session has no record of that question, so it is told.
    w.agent.onStart = async () => undefined;
    await w.chat.ask("and now?");
    await w.idle();
    expect(w.agent.last.sent[0]).toMatch(/<earlier-in-this-chat>\nUser: hello\?\n<\/earlier-in-this-chat>\n\nand now\?$/);
  });

  it("refuses a second question while it answers the first", async () => {
    const w = await open();
    w.agent.onSend = () => undefined;
    const first = w.chat.ask("one");
    await expect(w.chat.ask("two")).rejects.toThrow(/still answering/);
    await first;
    await expect(w.chat.ask("two")).rejects.toThrow(/still answering/);
    w.agent.last.end();
    await w.idle();
    expect(w.types().filter((t) => t === "user-message")).toHaveLength(1);
  });

  it("lets the next question in as soon as anyone hears that the turn is over", async () => {
    const w = await open();
    let again: Promise<void> | null = null;
    const { changed } = w.hooks;
    w.hooks.changed = (events) => {
      changed(events);
      if (!again && events.some((e) => e.type === "turn-complete")) again = w.chat.ask("two");
    };
    await w.chat.ask("one");
    await w.until(() => w.types().filter((t) => t === "turn-complete").length === 2);
    await again;
    expect(w.agent.sessions).toHaveLength(1);
  });

  it("records a failed turn, and carries on with the same agent", async () => {
    const w = await open();
    w.agent.onSend = (s) => s.end("failed", "Rate limit reached");
    await w.chat.ask("one");
    await w.idle();
    expect(lastOf(w.heard, "turn-complete").payload).toEqual({ status: "failed", error: "Rate limit reached" });
    w.agent.onSend = (s) => {
      s.say("Better.");
      s.end();
    };
    await w.chat.ask("two");
    await w.idle();
    expect(w.agent.sessions).toHaveLength(1);
    expect(lastOf(w.heard, "agent-message").payload.text).toBe("Better.");
  });

  it("survives the agent dying mid-answer: keeps what it said, and resumes with a new process", async () => {
    const w = await open();
    w.agent.onSend = (s) => {
      s.listener.delta("m1", 'Half an ans\n```coordinator\n{"suggest"');
      s.die();
    };
    await w.chat.ask("one");
    await w.idle();
    expect(lastOf(w.heard, "agent-message").payload).toEqual({ itemId: "m1", text: "Half an ans", suggestions: [], memory: [] });
    expect(lastOf(w.heard, "turn-complete").payload).toEqual({ status: "failed", error: "Codex stopped (exit 3)." });
    const id = w.agent.last.sessionId;
    w.agent.onSend = (s) => s.listener.closed(); // Dies without a word about the turn.
    await w.chat.ask("two");
    await w.idle();
    expect(w.agent.sessions).toHaveLength(2);
    expect(w.agent.last).toMatchObject({ sessionId: id, resumed: true });
    expect(lastOf(w.heard, "turn-complete").payload.status).toBe("failed");
  });
});

describe("stopping", () => {
  it("keeps what had been said", async () => {
    const w = await open();
    w.agent.onSend = (s) => s.listener.delta("m1", "I was going to s");
    await w.chat.ask("one");
    await w.chat.stop();
    await w.idle();
    expect(lastOf(w.heard, "agent-message").payload.text).toBe("I was going to s");
    expect(lastOf(w.heard, "turn-complete").payload).toEqual({ status: "interrupted", error: null });
  });

  it("works before the agent has started", async () => {
    const w = await open();
    let started!: () => void;
    w.agent.onStart = () => new Promise((r) => (started = r));
    const asked = w.chat.ask("one");
    await w.until(() => started !== undefined);
    await w.chat.stop();
    started();
    await asked;
    expect(w.agent.last.sent).toEqual([]);
    expect(lastOf(w.heard, "turn-complete").payload.status).toBe("interrupted");
    expect(w.chat.state()).toEqual({ running: false, elsewhere: false, previous: false });
  });

  it("works on an agent that does not listen, by closing it", async () => {
    const w = await windowOn(tempDir("ac-store-"), null, new FakeAgent(), "one", 20);
    w.agent.listens = false;
    w.agent.onSend = () => undefined;
    await w.chat.ask("one");
    await w.chat.stop();
    await w.idle();
    expect(w.agent.last.disposed).toBe(true);
    // Whatever the old process still says is not for this chat.
    w.agent.last.say("Too late");
    w.agent.onSend = (s) => s.end();
    await w.chat.ask("two");
    await w.idle();
    expect(w.types().filter((t) => t === "agent-message")).toHaveLength(0);
    expect(w.agent.sessions).toHaveLength(2);
  });
});

describe("the agent's process", () => {
  it("is gone before the next one opens the same conversation", async () => {
    const w = await windowOn(tempDir("ac-store-"), null, new FakeAgent(), "one", 5);
    w.agent.listens = false;
    w.agent.onSend = () => undefined;
    let exit!: () => void;
    w.agent.onDispose = () => new Promise((r) => (exit = r));
    await w.chat.ask("one");
    await w.chat.stop();
    await w.idle();
    // Told that it is over, the user asks again at once, while the old process takes its time.
    w.agent.onSend = (s) => s.end();
    const asked = w.chat.ask("two");
    await new Promise((r) => setTimeout(r, 40));
    expect(w.agent.sessions).toHaveLength(1);
    exit();
    await asked;
    expect(w.agent.sessions).toHaveLength(2);
    expect(w.agent.last).toMatchObject({ resumed: true });
  });

  it("lets go of the conversation once another window has asked something", async () => {
    const root = tempDir("ac-store-");
    const one = await windowOn(root, null, new FakeAgent(), "one");
    const two = await windowOn(root, null, new FakeAgent(), "two");
    await one.chat.ask("one");
    await one.idle();
    await one.chat.sync();
    expect(one.agent.last.disposed).toBe(false);
    await two.chat.ask("two");
    await one.chat.sync();
    expect(one.agent.last.disposed).toBe(true);
    await two.idle();
  });
});

describe("the chat after a restart", () => {
  it("is still there, and resumes the agent's session", async () => {
    const root = tempDir("ac-store-");
    const one = await windowOn(root, null);
    await one.chat.ask("Remember me");
    await one.idle();
    await one.chat.dispose("closed");
    const two = await windowOn(root, null);
    expect(two.types()).toEqual(["user-message", "session-started", "agent-message", "turn-complete"]);
    await two.chat.ask("still there?");
    await two.idle();
    expect(two.agent.last.options.resumeSessionId).toBe(one.agent.last.sessionId);
    expect(two.agent.last.sent[0]).not.toContain("<earlier-in-this-chat>");
    expect(two.types().filter((t) => t === "session-started")).toHaveLength(1);
  });

  it("carries on in a new session, told what was said, when the old one is gone", async () => {
    const root = tempDir("ac-store-");
    const one = await windowOn(root, null);
    await one.chat.ask("My favourite number is 7");
    await one.idle();
    await one.chat.dispose("closed");
    const two = await windowOn(root, null);
    two.agent.forgotten.add(one.agent.last.sessionId);
    await two.chat.ask("Which one was it?");
    await two.idle();
    expect(two.agent.last.sent[0]).toContain("User: My favourite number is 7\n\nYou: Hello.");
    expect(lastOf(two.heard, "session-started").payload.sessionId).toBe(two.agent.last.sessionId);
  });

  it("ends a question that a crashed window left open", async () => {
    const root = tempDir("ac-store-");
    await windowOn(root, null);
    appendFileSync(path.join(root, "chat.jsonl"), line("user-message", { text: "one" }) + '{"v":1,"ts":"2026-');
    const w = await windowOn(root, null);
    expect(w.types()).toEqual(["user-message", "turn-complete"]);
    expect(lastOf(w.heard, "turn-complete").payload.status).toBe("interrupted");
    await w.chat.ask("two");
    await w.idle();
    expect(w.types().filter((t) => t === "turn-complete")).toHaveLength(2);
  });

  it("starts over with New chat, and keeps the old log", async () => {
    const w = await open();
    await w.chat.ask("one");
    await w.idle();
    const first = w.agent.last;
    await w.chat.newChat();
    expect(w.heard).toEqual([]);
    expect(first.disposed).toBe(true);
    const kept = readdirSync(path.dirname(w.file)).filter((f) => /^chat-\d{8}T\d{6}\.jsonl$/.test(f));
    expect(kept).toHaveLength(1);
    expect(readFileSync(path.join(path.dirname(w.file), kept[0]!), "utf8")).toContain('"text":"one"');
    // Straight away, while an answer is under way too.
    w.agent.onSend = () => undefined;
    await w.chat.ask("two");
    expect(w.agent.last.options.resumeSessionId).toBeNull();
    expect(w.agent.last.sent[0]).not.toContain("<earlier-in-this-chat>");
    await w.chat.newChat();
    expect(w.heard).toEqual([]);
    expect(w.chat.state()).toEqual({ running: false, elsewhere: false, previous: true });
    expect(readdirSync(path.dirname(w.file)).filter((f) => f.startsWith("chat-"))).toHaveLength(2);
  });

  it("goes back to the chat that New chat set aside, until something is asked in the new one", async () => {
    const w = await open();
    await expect(w.chat.previousChat()).rejects.toThrow(/no earlier chat/);
    await w.chat.ask("one");
    await w.idle();
    const before = [...w.heard];
    const session = w.agent.last.sessionId;
    expect(w.chat.state().previous).toBe(false);
    await w.chat.newChat();
    expect(w.chat.state().previous).toBe(true);
    await w.chat.previousChat();
    expect(w.heard).toEqual(before);
    expect(w.chat.state()).toEqual({ running: false, elsewhere: false, previous: false });
    // It carries on, with the agent's own record of it.
    await w.chat.ask("two");
    await w.idle();
    expect(w.agent.last.options.resumeSessionId).toBe(session);
    // With something in the new chat, there is no going back over it.
    await w.chat.newChat();
    await w.chat.ask("three");
    await w.idle();
    expect(w.chat.state().previous).toBe(false);
    await expect(w.chat.previousChat()).rejects.toThrow(/no earlier chat/);
    expect(readFileSync(w.file, "utf8")).toContain('"text":"three"');
  });

  it("ends the answer with a reason when the project closes, and goes on when it is only opened again", async () => {
    const root = tempDir("ac-store-");
    const w = await windowOn(root, null);
    w.agent.onSend = () => undefined;
    await w.chat.ask("one");
    // A refresh opens the same project again while the agent works.
    const again = await openWorkspace({ root, mode: "extension", name: "app", repoRoot: null });
    w.chat.use(again);
    w.agent.last.say(`Noted.${block({ memory: [{ heading: "Goals", body: "- Seven" }] })}`);
    w.agent.last.end();
    await w.idle();
    expect((await again.memory.view()).sections.find((s) => s.heading === "Goals")?.body).toBe("- Seven");
    await w.chat.ask("two");
    await w.chat.dispose("The project was reloaded.");
    expect(lastOf(w.heard, "turn-complete").payload).toEqual({ status: "interrupted", error: "The project was reloaded." });
    expect(w.agent.last.disposed).toBe(true);
    expect(existsSync(path.join(root, "live", "chat", "turn.json"))).toBe(false);
  });

  it("sends a view that opens mid-answer the reply so far", async () => {
    const w = await open();
    w.agent.onSend = (s) => {
      s.listener.activity("Writing");
      s.listener.delta("m1", "So far");
    };
    await w.chat.ask("one");
    w.seen.deltas = "";
    w.chat.show();
    expect(w.types()).toEqual(["user-message", "session-started"]);
    expect(w.seen.deltas).toBe("So far");
    expect(w.seen.activity.at(-1)).toBe("Writing");
  });
});

describe("two windows on one project", () => {
  it("answers in one at a time, and shows it in both", async () => {
    const root = tempDir("ac-store-");
    const one = await windowOn(root, null, new FakeAgent(), "one");
    const two = await windowOn(root, null, new FakeAgent(), "two");
    one.agent.onSend = () => undefined;
    await one.chat.ask("from one");
    await two.chat.sync();
    expect(two.chat.state()).toEqual({ running: true, elsewhere: true, previous: false });
    expect(two.types()).toEqual(["user-message", "session-started"]);
    await expect(two.chat.ask("from two")).rejects.toThrow(/another VS Code window/);
    await expect(two.chat.stop()).rejects.toThrow(/another VS Code window/);
    await expect(two.chat.newChat()).rejects.toThrow(/another VS Code window/);
    expect(one.chat.state()).toEqual({ running: true, elsewhere: false, previous: false });
    one.agent.last.say("Hello, one.");
    one.agent.last.end();
    await one.idle();

    await two.chat.sync();
    expect(two.chat.state()).toEqual({ running: false, elsewhere: false, previous: false });
    expect(two.heard).toEqual(one.heard);
    // Each window's agent process only knows what was asked through it, so the next one starts afresh.
    await two.chat.ask("from two");
    await two.idle();
    expect(two.agent.last.options.resumeSessionId).toBe(one.agent.last.sessionId);
    one.agent.onSend = (s) => s.end();
    await one.chat.ask("one again");
    await one.idle();
    expect(one.agent.sessions).toHaveLength(2);
    expect(one.agent.sessions[0]!.disposed).toBe(true);
  });

  it("shows the question of a window that died as open until it is closed, and closes it", async () => {
    const root = tempDir("ac-store-");
    const one = await windowOn(root, null, new FakeAgent(), "one");
    const two = await windowOn(root, null, new FakeAgent(), "two");
    one.agent.onSend = () => undefined;
    await one.chat.ask("from one");
    await two.chat.sync();
    const lease = path.join(root, "live", "chat", "turn.json");
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(lease, JSON.stringify({ ...JSON.parse(readFileSync(lease, "utf8")), pid: gone }));
    expect(two.chat.state()).toEqual({ running: true, elsewhere: true, previous: false });
    await two.chat.stop();
    expect(lastOf(two.heard, "turn-complete").payload).toMatchObject({ status: "interrupted", error: expect.stringContaining("closed before the answer") });
    expect(two.chat.state()).toEqual({ running: false, elsewhere: false, previous: false });
  });

  it("follows a new chat started in the other window", async () => {
    const root = tempDir("ac-store-");
    const one = await windowOn(root, null, new FakeAgent(), "one");
    const two = await windowOn(root, null, new FakeAgent(), "two");
    await one.chat.ask("one");
    await one.idle();
    await two.chat.sync();
    await two.chat.newChat();
    await two.chat.ask("two");
    await two.idle();
    // As long as the old log was, but another one.
    expect(two.heard).toHaveLength(one.heard.length);
    await one.chat.sync();
    expect(one.heard).toEqual(two.heard);
    await one.chat.ask("three");
    await one.idle();
    expect(one.agent.last.options.resumeSessionId).toBe(two.agent.last.sessionId);
  });

  it("does not lock a thread that is called chat, coordinator or turn", async () => {
    const w = await open(tempRepo());
    w.agent.onSend = () => undefined;
    await w.chat.ask("one");
    for (const name of ["chat", "coordinator", "turn"]) {
      const t = await w.ws.threads!.create({ name, agent: "codex" });
      expect(t.id).toBe(name);
      expect(await w.ws.threads!.leases.acquire(t.id)).toBeNull();
      const other = new TurnLeases(path.join(w.ws.store.root, "live"), { window: "two" });
      expect(await other.elsewhere(t.id)).toMatchObject({ window: "one" });
      await w.ws.threads!.leases.release(t.id);
    }
    expect(w.chat.state()).toEqual({ running: true, elsewhere: false, previous: false });
  });
});

describe("suggestions", () => {
  async function suggested() {
    const root = tempDir("ac-store-");
    const repo = tempRepo();
    const w = await windowOn(root, repo);
    const t = await w.ws.threads!.create({ name: "Fix login", agent: "codex" });
    w.agent.onSend = (s) => {
      s.say(
        `Take these.${block({
          suggest: [
            { type: "start-thread", name: "Add tests", task: "Write tests" },
            { type: "message-thread", threadId: t.id, text: "Check Safari" },
            { type: "message-thread", threadId: "no-such-thread", text: "hi" },
          ],
        })}`,
      );
      s.end();
    };
    await w.chat.ask("split this");
    await w.idle();
    const [start, message] = suggestions(w.heard);
    return { ...w, root, repo, thread: t, start: start!, message: message! };
  }

  it("start nothing by themselves", async () => {
    const w = await suggested();
    expect(suggestions(w.heard)).toHaveLength(2);
    expect(w.ws.threads!.list().map((t) => t.id)).toEqual(["fix-login"]);
    expect(w.seen.messages).toEqual([]);
  });

  it("start a thread once, however often they are taken", async () => {
    const w = await suggested();
    await Promise.all([w.chat.take(w.start.id), w.chat.take(w.start.id)]);
    await w.chat.take(w.start.id);
    await w.chat.dismiss(w.start.id);
    expect(w.ws.threads!.list().map((t) => t.id).sort()).toEqual(["add-tests", "fix-login"]);
    expect(w.seen.messages).toEqual([["add-tests", "Write tests"]]);
    expect(w.heard.filter((e) => e.type === "suggestion-done").map((e) => e.payload)).toEqual([
      { suggestionId: w.start.id, outcome: "taken", threadId: "add-tests" },
    ]);
  });

  it("are done once across windows too", async () => {
    const w = await suggested();
    const other = await windowOn(w.root, w.repo, new FakeAgent(), "two");
    await Promise.all([w.chat.take(w.message.id), other.chat.take(w.message.id)]);
    await other.chat.take(w.message.id);
    expect([...w.seen.messages, ...other.seen.messages]).toEqual([["fix-login", "Check Safari"]]);
  });

  it("stay when the thread cannot take the message, and when none can be made", async () => {
    const w = await suggested();
    w.hooks.messageThread = async () => {
      throw new Error("Restore the thread before sending it a message.");
    };
    await expect(w.chat.take(w.message.id)).rejects.toThrow(/Restore the thread/);
    w.hooks.createThread = async () => {
      throw new Error("This project already has 8 worktrees, its limit.");
    };
    await expect(w.chat.take(w.start.id)).rejects.toThrow(/its limit/);
    expect(w.types()).not.toContain("suggestion-done");
    w.hooks.messageThread = async (id, text) => void w.seen.messages.push([id, text]);
    await w.chat.take(w.message.id);
    expect(w.seen.messages).toEqual([["fix-login", "Check Safari"]]);
  });

  it("count as taken once the thread exists, even if its agent did not take the task", async () => {
    const w = await suggested();
    w.hooks.messageThread = async () => {
      throw new Error("Codex isn't installed");
    };
    await expect(w.chat.take(w.start.id)).rejects.toThrow("Codex isn't installed");
    expect(lastOf(w.heard, "suggestion-done").payload).toMatchObject({ outcome: "taken", threadId: "add-tests" });
  });

  it("can be dismissed, and are gone with their chat", async () => {
    const w = await suggested();
    await w.chat.dismiss(w.start.id);
    await w.chat.take(w.start.id);
    expect(w.ws.threads!.list()).toHaveLength(1);
    expect(lastOf(w.heard, "suggestion-done").payload).toEqual({ suggestionId: w.start.id, outcome: "dismissed", threadId: null });
    await w.chat.newChat();
    await expect(w.chat.take(w.message.id)).rejects.toThrow(/earlier chat/);
  });
});

describe("the memory", () => {
  const remember = (w: Awaited<ReturnType<typeof open>>, memory: unknown[], text = "Noted.") => {
    w.agent.onSend = (s) => {
      s.say(text + block({ memory }));
      s.end();
    };
    return w.chat.ask("remember").then(w.idle);
  };
  const body = async (w: Awaited<ReturnType<typeof open>>, heading: string) =>
    (await w.ws.memory.view()).sections.find((s) => s.heading === heading)?.body;

  it("changes at once where the coordinator writes, and waits for the user's OK where they do", async () => {
    const w = await open();
    await w.ws.memory.writeSection("Goals", "- Mine", "user");
    await remember(w, [
      { heading: "conventions", body: "- Use pnpm" },
      { heading: "Goals", body: "- Ours", reason: "You said so" },
      { heading: "Release", body: "- Fridays" },
    ]);
    expect(lastOf(w.heard, "agent-message").payload.memory).toEqual([
      { heading: "Conventions", applied: true },
      { heading: "Goals", applied: false },
      { heading: "Release", applied: true },
    ]);
    expect(await body(w, "Conventions")).toBe("- Use pnpm");
    expect(await body(w, "Goals")).toBe("- Mine");
    expect((await w.ws.memory.view()).proposals).toMatchObject([{ heading: "Goals", after: "- Ours", reason: "You said so", by: "coordinator" }]);
    // Saying the same again is not a change.
    await remember(w, [{ heading: "Conventions", body: "- Use pnpm" }]);
    expect(lastOf(w.heard, "agent-message").payload.memory).toEqual([]);
  });

  it("says so when a change was not made, whatever the reply claims", async () => {
    const w = await open();
    writeFileSync(w.ws.store.memoryFile, "## Goals\n\n- a\n\n## Goals\n\n- b\n");
    await remember(w, [{ heading: "Goals", body: "- c" }], "Saved.");
    expect(lastOf(w.heard, "agent-message").payload).toMatchObject({
      text: expect.stringMatching(/^Saved\.\n\n\(The memory was not changed\. memory\.md has more than one section called "Goals"/),
      memory: [],
    });
    await remember(w, [{ heading: "", body: "" }], "Saved.");
    expect(lastOf(w.heard, "agent-message").payload.text).toMatch(/^Saved\.\n\n\(Part of this reply could not be read/);
    expect(w.seen.logged.at(-1)).toContain('{"heading":"","body":""}');
  });
});
