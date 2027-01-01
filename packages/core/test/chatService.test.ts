import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AgentEvent, type AgentStatus, type ChatEvent, startsTurn, type Suggestion } from "../src/index";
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
  /** The plan runs out in the middle of the turn. */
  runOut(resetsAt: string | null): void {
    this.emit("turn-complete", { turnId: "t", status: "failed", error: "You've hit your usage limit.", limit: { resetsAt } });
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
  const settings = { startTasks: false, autoMemory: true, autoResume: true };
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
    startThread: async (s, by) => {
      const queued = { text: s.task, by, after: s.after };
      return (await ws.threads!.create({ name: s.name, agent: "codex", place: s.place, queued })).id;
    },
    settings: () => settings,
    messageThread: async (id, text) => void seen.messages.push([id, text]),
    changesOf: () => null,
    failed: (err) => void seen.failed.push(err),
    log: (l) => void seen.logged.push(l),
  };
  const chat = new ChatService(ws, { cwd: repo ?? root, agent, hooks, window: name, stopGraceMs });
  await chat.sync();
  const until = async (test: () => boolean | Promise<boolean>) => {
    const end = Date.now() + 15_000;
    while (!(await test())) {
      if (Date.now() > end) throw new Error(`never happened; the log: ${JSON.stringify(heard.map((e) => [e.type, e.payload]))}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  /** Until the turn is over and its end was heard of, which comes just after. */
  const idle = () =>
    until(async () => heard.filter((e) => startsTurn(e) || e.type === "turn-complete").at(-1)?.type === "turn-complete" && !chat.state().running);
  const file = path.join(root, "chat.jsonl");
  return { ws, chat, agent, hooks, settings, heard, seen, until, idle, file, types: () => heard.map((e) => e.type) };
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
    expect(w.agent.last.sent[0]).toContain(`{"id":"fix-login","name":"Fix login","status":"idle","branch":"ac/fix-login","folder":${JSON.stringify(t.worktreePath)},"lastSaid":"The form posts twice."}`);
  });

  it("refuses when the agent is missing or signed out, says what to do, and writes nothing", async () => {
    const w = await open();
    w.agent.status = { ...READY, state: "signed-out", fix: "codex login", message: "Codex isn't signed in." };
    await expect(w.chat.ask("hello?")).rejects.toThrow('Codex isn\'t signed in. Run "codex login" in a terminal, then send your message again.');
    expect(existsSync(w.file)).toBe(false);
    expect(w.chat.state()).toEqual({ running: false, elsewhere: false });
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

  it("takes a second message while it answers the first, and no third", async () => {
    const w = await open();
    w.agent.onSend = () => undefined;
    await w.chat.ask("one");
    const second = w.chat.ask("two");
    await expect(w.chat.ask("three")).rejects.toThrow(/still waiting/);
    expect(w.types().filter((t) => t === "user-message")).toHaveLength(1);
    w.agent.last.end();
    await second;
    w.agent.last.end();
    await w.idle();
    expect(w.types().filter((t) => t === "user-message")).toHaveLength(2);
    expect(w.agent.sessions).toHaveLength(1);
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
      s.listener.delta("m1", 'Half an ans\n```coordinator\n{"do"');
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

describe("what the user has seen", () => {
  it("is kept for every window, and through a restart", async () => {
    const root = tempDir("ac-store-");
    const one = await windowOn(root, null, new FakeAgent(), "one");
    const two = await windowOn(root, null, new FakeAgent(), "two");
    await one.chat.ask("What next?");
    await one.idle();
    expect(one.chat.unseen()).toEqual([[]]);
    await two.chat.sync();
    expect(two.chat.unseen()).toEqual([[]]);

    // However often it is said, one line in the log is enough.
    await Promise.all([two.chat.seen(), two.chat.seen()]);
    await two.chat.seen();
    expect(two.types().filter((t) => t === "seen")).toHaveLength(1);
    await one.chat.sync();
    expect(one.chat.unseen()).toEqual([]);
    expect((await windowOn(root, null, new FakeAgent(), "three")).chat.unseen()).toEqual([]);

    // It is no turn: the same agent goes on, and the next answer is new again.
    await one.chat.ask("And then?");
    await one.idle();
    expect(one.agent.sessions).toHaveLength(1);
    expect(one.chat.unseen()).toEqual([[]]);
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
    expect(w.chat.state()).toEqual({ running: false, elsewhere: false });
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

  /** Runs `then` at the moment the chat first lets go of its turn, before the lease's file is gone. */
  const onRelease = (then: () => unknown) => {
    const release = TurnLeases.prototype.release;
    let first = true;
    return vi.spyOn(TurnLeases.prototype, "release").mockImplementation(function (this: TurnLeases, id) {
      const released = release.call(this, id);
      if (first) then();
      first = false;
      return released;
    });
  };

  it("answers the message that waits when the turn ends by itself just as Stop gives up on it", async () => {
    const root = tempDir("ac-store-");
    const w = await windowOn(root, null, new FakeAgent(), "one", 20);
    let found!: (status: AgentStatus) => void;
    w.agent.detect = () => new Promise((r) => (found = r));
    const first = w.chat.ask("one").catch((err: Error) => err.message);
    await w.until(() => found !== undefined);
    const second = w.chat.ask("two");
    // Stop's time is up, which lets go of the turn. While it does, the first message gives up too.
    const spy = onRelease(() => {
      w.agent.detect = async () => READY;
      found(READY);
    });
    try {
      await w.chat.stop();
      expect(await first).toBe("Stopped before your message was sent.");
      await second;
      await w.idle();
    } finally {
      spy.mockRestore();
    }
    expect(w.types()).toEqual(["user-message", "session-started", "agent-message", "turn-complete"]);
    expect(w.agent.last.sent[0]).toMatch(/two$/);
    // Every other window can ask as well.
    const other = await windowOn(root, null, new FakeAgent(), "two");
    expect(other.chat.state()).toEqual({ running: false, elsewhere: false });
    await other.chat.ask("three");
    await other.idle();
  });

  it("leaves the next turn alone when it is pressed just as the turn ends", async () => {
    const w = await windowOn(tempDir("ac-store-"), null, new FakeAgent(), "one", 20);
    w.agent.listens = false;
    w.agent.onSend = () => undefined;
    await w.chat.ask("one");
    const second = w.chat.ask("two");
    const spy = onRelease(() => void w.chat.stop());
    try {
      w.agent.last.end();
      await second;
    } finally {
      spy.mockRestore();
    }
    // Longer than Stop waits for a turn.
    await new Promise((r) => setTimeout(r, 60));
    expect(w.agent.last.disposed).toBe(false);
    w.agent.last.end();
    await w.idle();
    expect(w.types().filter((t) => t === "turn-complete")).toHaveLength(2);
  });

  it("lets the message that waits through when the user restarts the coordinator just as the turn ends", async () => {
    const w = await open();
    w.agent.onSend = () => undefined;
    await w.chat.ask("one");
    const second = w.chat.ask("two");
    let restarted: Promise<void> | undefined;
    const spy = onRelease(() => (restarted = w.chat.restart()));
    try {
      w.agent.last.end();
      await second;
      await restarted;
    } finally {
      spy.mockRestore();
    }
    w.agent.last.end();
    await w.idle();
    w.agent.onSend = (s) => s.end();
    await w.chat.ask("three");
    await w.idle();
    expect(w.types().filter((t) => t === "user-message")).toHaveLength(3);
  });

  it("lets it through when the restart comes just as the end of the turn is written down", async () => {
    const w = await open();
    w.agent.onSend = () => undefined;
    await w.chat.ask("one");
    const second = w.chat.ask("two");
    w.agent.last.end();
    await Promise.resolve();
    await w.chat.restart();
    await second;
    w.agent.last.end();
    await w.idle();
    expect(w.types().filter((t) => t === "user-message")).toHaveLength(2);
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

  it("starts a new session, told what was said, when an update has changed what the coordinator is told", async () => {
    const root = tempDir("ac-store-");
    // As versions before this one wrote it, and as a later one with other instructions would.
    for (const payload of [{ sessionId: "ses-old" }, { sessionId: "ses-old", role: "another" }]) {
      appendFileSync(path.join(root, "chat.jsonl"), line("user-message", { text: "one" }) + line("session-started", payload) + line("turn-complete", { status: "completed", error: null }));
      const w = await windowOn(root, null);
      await w.chat.ask("two");
      await w.idle();
      expect(w.agent.last.options.resumeSessionId).toBeNull();
      expect(w.agent.last.sent[0]).toContain("<earlier-in-this-chat>\nUser: one");
      // Once is enough: the next process resumes the new session.
      await w.chat.dispose("closed");
      const next = await windowOn(root, null);
      await next.chat.ask("three");
      await next.idle();
      expect(next.agent.last.options.resumeSessionId).toBe(w.agent.last.sessionId);
      await next.chat.dispose("closed");
    }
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

  it("gets a new session when the user restarts it, and keeps the conversation", async () => {
    const w = await open();
    await w.chat.restart();
    expect(w.heard).toEqual([]);
    await w.chat.ask("one");
    await w.idle();
    const first = w.agent.last;
    // While an answer is under way too.
    w.agent.onSend = () => undefined;
    await w.chat.ask("two");
    await w.chat.restart();
    expect(first.disposed).toBe(true);
    expect(w.chat.state()).toEqual({ running: false, elsewhere: false });
    expect(w.types().slice(-2)).toEqual(["turn-complete", "restarted"]);
    await w.chat.ask("three");
    expect(w.agent.last.options.resumeSessionId).toBeNull();
    expect(w.agent.last.sent[0]).toContain("<earlier-in-this-chat>\nUser: one\n\nYou: Hello.\n\nUser: two");
    w.agent.last.end();
    await w.idle();
  });

  /** A window whose first message is being answered while its second one waits. Closing that agent waits for `close`. */
  const waiting = async (root = tempDir("ac-store-")) => {
    const w = await windowOn(root, null, new FakeAgent(), "one", 20);
    w.agent.onSend = (s) => s.listener.delta("m1", "I was going to s");
    await w.chat.ask("one");
    const first = w.agent.last;
    let close!: () => void;
    const closing = new Promise<void>((r) => (close = r));
    w.agent.onDispose = () => closing;
    w.agent.onSend = (s) => {
      s.say("Hello.");
      s.end();
    };
    const second = w.chat.ask("two").then(() => null, (err: Error) => err.message);
    return { ...w, root, first, close, second };
  };
  /** The second message was answered once, by a new session, and the chat is free in every window. */
  const answered = async (w: Awaited<ReturnType<typeof waiting>>) => {
    expect(await w.second).toBeNull();
    await w.idle();
    expect(w.types()).toEqual([
      ...["user-message", "session-started", "agent-message", "turn-complete", "restarted"],
      ...["user-message", "session-started", "agent-message", "turn-complete"],
    ]);
    expect(w.heard.flatMap((e) => (e.type === "turn-complete" ? [e.payload] : []))).toEqual([
      { status: "interrupted", error: null },
      { status: "completed", error: null },
    ]);
    expect(w.first.disposed).toBe(true);
    expect(w.agent.sessions).toHaveLength(2);
    expect(w.agent.last.options.resumeSessionId).toBeNull();
    expect(w.agent.last.sent).toHaveLength(1);
    expect(w.agent.last.sent[0]).toMatch(/two$/);
    expect(w.seen.failed).toEqual([]);
    const other = await windowOn(w.root, null, new FakeAgent(), "two");
    await other.chat.ask("three");
    await other.idle();
  };

  it("answers the message that waited, once, in the new session", async () => {
    const w = await waiting();
    const restarted = w.chat.restart();
    w.close();
    await restarted;
    await answered(w);
  });

  it("answers it too when the user presses Restart twice, or Stop while it restarts", async () => {
    const w = await waiting();
    const restarted = [w.chat.restart(), w.chat.restart()];
    await w.until(() => w.types().includes("turn-complete"));
    await w.chat.stop();
    restarted.push(w.chat.restart());
    // Longer than Stop waits for a turn.
    await new Promise((r) => setTimeout(r, 60));
    await expect(w.chat.ask("three")).rejects.toThrow(/still waiting/);
    w.close();
    await Promise.all(restarted);
    await answered(w);
  });

  it("keeps other windows out until it is done", async () => {
    const w = await waiting();
    const two = await windowOn(w.root, null, new FakeAgent(), "two");
    const restarted = w.chat.restart();
    await w.until(() => w.types().includes("turn-complete"));
    await two.chat.sync();
    await expect(two.chat.ask("mine")).rejects.toThrow(/another VS Code window/);
    await expect(two.chat.restart()).rejects.toThrow(/another VS Code window/);
    w.close();
    await restarted;
    await answered(w);
  });

  it("hands the message that waited back when the project closes before it is done", async () => {
    const w = await waiting();
    const restarted = w.chat.restart();
    const closed = w.chat.dispose("The project was reloaded.");
    w.close();
    await Promise.all([restarted, closed]);
    expect(await w.second).toBe("The project was closed before your message was sent.");
    expect(w.types().filter((t) => t === "user-message")).toHaveLength(1);
    expect(w.agent.sessions).toHaveLength(1);
    expect(existsSync(path.join(w.root, "live", "chat", "turn.json"))).toBe(false);
  });

  it("ends a question that was just being written down before it answers the one that waited", async () => {
    const w = await open();
    const append = w.ws.store.appendChat.bind(w.ws.store);
    let restarted: Promise<void> | undefined;
    const spy = vi.spyOn(w.ws.store, "appendChat").mockImplementation((e) => {
      if (e.type === "user-message") restarted ??= w.chat.restart();
      return append(e);
    });
    await Promise.all([w.chat.ask("one"), w.chat.ask("two")]);
    await restarted;
    await w.idle();
    spy.mockRestore();
    expect(w.types()).toEqual(["user-message", "turn-complete", "user-message", "session-started", "agent-message", "turn-complete"]);
    expect(w.agent.last.sent[0]).toMatch(/two$/);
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
  it("waits for sync instead of retrying a report while another window answers", async () => {
    const root = tempDir("ac-store-");
    const one = await windowOn(root, null, new FakeAgent(), "one");
    const two = await windowOn(root, null, new FakeAgent(), "two");
    one.agent.onSend = () => undefined;
    await one.chat.ask("hold");
    await two.chat.sync();
    await two.chat.report({ id: "a", name: "A", status: "completed" });
    expect(two.seen.logged).toEqual([]);
    one.agent.last.end();
    await one.idle();
    await two.chat.sync();
    await two.idle();
    expect(two.types().filter((type) => type === "threads-finished")).toHaveLength(1);
  });

  it("answers in one at a time, and shows it in both", async () => {
    const root = tempDir("ac-store-");
    const one = await windowOn(root, null, new FakeAgent(), "one");
    const two = await windowOn(root, null, new FakeAgent(), "two");
    one.agent.onSend = () => undefined;
    await one.chat.ask("from one");
    await two.chat.sync();
    expect(two.chat.state()).toEqual({ running: true, elsewhere: true });
    expect(two.types()).toEqual(["user-message", "session-started"]);
    await expect(two.chat.ask("from two")).rejects.toThrow(/another VS Code window/);
    await expect(two.chat.stop()).rejects.toThrow(/another VS Code window/);
    await expect(two.chat.restart()).rejects.toThrow(/another VS Code window/);
    expect(one.chat.state()).toEqual({ running: true, elsewhere: false });
    one.agent.last.say("Hello, one.");
    one.agent.last.end();
    await one.idle();

    await two.chat.sync();
    expect(two.chat.state()).toEqual({ running: false, elsewhere: false });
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
    expect(two.chat.state()).toEqual({ running: true, elsewhere: true });
    await two.chat.stop();
    expect(lastOf(two.heard, "turn-complete").payload).toMatchObject({ status: "interrupted", error: expect.stringContaining("closed before the answer") });
    expect(two.chat.state()).toEqual({ running: false, elsewhere: false });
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
    expect(w.chat.state()).toEqual({ running: true, elsewhere: false });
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
          do: [
            { type: "start-task", name: "Add tests", task: "Write tests" },
            { type: "message-task", taskId: t.id, text: "Check Safari" },
            { type: "message-task", taskId: "no-such-task", text: "hi" },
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

  it("start nothing by themselves when the user wants to be asked", async () => {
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
    expect(w.ws.threads!.get("add-tests")).toMatchObject({ place: "auto", worktreePath: null, queued: { text: "Write tests", by: "user", after: null } });
    expect(w.heard.filter((e) => e.type === "suggestion-done").map((e) => e.payload)).toEqual([
      { suggestionId: w.start.id, outcome: "taken", threadId: "add-tests", by: "user" },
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
    w.hooks.startThread = async () => {
      throw new Error("This repository has no commits yet.");
    };
    await expect(w.chat.take(w.start.id)).rejects.toThrow(/no commits yet/);
    expect(w.types()).not.toContain("suggestion-done");
    w.hooks.messageThread = async (id, text) => void w.seen.messages.push([id, text]);
    await w.chat.take(w.message.id);
    expect(w.seen.messages).toEqual([["fix-login", "Check Safari"]]);
  });

  it("can be dismissed", async () => {
    const w = await suggested();
    await w.chat.dismiss(w.start.id);
    await w.chat.take(w.start.id);
    expect(w.ws.threads!.list()).toHaveLength(1);
    expect(lastOf(w.heard, "suggestion-done").payload).toEqual({ suggestionId: w.start.id, outcome: "dismissed", threadId: null, by: "user" });
    await expect(w.chat.take("no-such-suggestion")).rejects.toThrow(/no longer there/);

    // The coordinator hears of it with the next message, and only then.
    const told: string[] = [];
    w.agent.onSend = (s, text) => {
      told.push(text);
      s.end();
    };
    await w.chat.ask("where are we?");
    await w.idle();
    await w.chat.ask("and now?");
    await w.idle();
    expect(told[0]).toContain('The user dismissed these cards of yours, so they no longer wait for a click: "Add tests".');
    expect(told[1]).not.toContain("dismissed these cards");
  });

  it("are known to wait, for as long as they do", async () => {
    const w = await suggested();
    const told: string[] = [];
    w.agent.onSend = (s, text) => {
      told.push(text);
      s.say("Here.");
      s.end();
    };
    const ask = async (text: string) => {
      await w.chat.ask(text);
      await w.idle();
      return told.at(-1)!;
    };
    const wait = "These cards of yours still wait for the user to click or dismiss them:";
    expect(await ask("what is waiting?")).toContain(`${wait} "Add tests", "message to fix-login".`);
    await w.chat.dismiss(w.start.id);
    // One was dismissed, and the other is told of each time, not only right after that.
    for (const again of [1, 2]) expect(await ask(`and now? ${again}`)).toContain(`${wait} "message to fix-login".`);
    await w.chat.restart();
    expect(await ask("fresh start")).toContain(`${wait} "message to fix-login".`);
    // Nobody can send it to an archived task.
    await w.ws.threads!.archive("fix-login");
    expect(await ask("anything left?")).not.toContain(wait);
    await w.ws.threads!.restore("fix-login");
    expect(await ask("and now?")).toContain(wait);
    await w.chat.take(w.message.id);
    expect(await ask("anything left?")).not.toContain(wait);
  });

  it("are known to be dismissed after a turn that never reached the coordinator, and in a new session", async () => {
    const w = await suggested();
    await w.chat.dismiss(w.start.id);
    w.agent.onSend = () => Promise.reject(new Error("no connection"));
    await w.chat.ask("where are we?");
    await w.idle();
    const told: string[] = [];
    w.agent.onSend = (s, text) => {
      told.push(text);
      s.say("Here.");
      s.end();
    };
    await w.chat.ask("again");
    await w.idle();
    expect(told[0]).toContain('no longer wait for a click: "Add tests".');
    // What of its block could not be used was not told either.
    expect(told[0]).toContain("no-such-task");
    await w.chat.ask("and now?");
    await w.idle();
    expect(told[1]).not.toMatch(/dismissed these cards|no-such-task/);
    await w.chat.restart();
    await w.chat.ask("fresh start");
    await w.idle();
    expect(told[2]).toContain('no longer wait for a click: "Add tests".');
  });
});

describe("work the coordinator starts", () => {
  const wants = (...work: unknown[]) => (s: FakeSession) => {
    s.say(`On it.${block({ do: work })}`, `m${Math.random()}`);
    s.end();
  };
  const taken = (events: ChatEvent[]) => events.flatMap((e) => (e.type === "suggestion-done" ? [[e.payload.threadId, e.payload.by]] : []));
  async function working() {
    const w = await open(tempRepo());
    w.settings.startTasks = true;
    return w;
  }

  it("starts at once, in the right place, and builds on what it names", async () => {
    const w = await working();
    w.agent.onSend = wants(
      { type: "start-task", name: "Find it", task: "Look", where: "read-only" },
      { type: "start-task", name: "Fix it", task: "Fix" },
      { type: "start-task", name: "Docs", task: "Write", after: "Fix it" },
    );
    await w.chat.ask("Do it all");
    await w.idle();
    const { threads } = w.ws;
    expect(threads!.get("find-it")).toMatchObject({ place: "read-only", worktreePath: null, queued: { by: "coordinator", after: null } });
    expect(threads!.get("fix-it")).toMatchObject({ place: "auto", queued: { text: "Fix" } });
    expect(threads!.get("docs").queued).toEqual({ text: "Write", by: "coordinator", after: "fix-it" });
    expect(taken(w.heard)).toEqual([["find-it", "coordinator"], ["fix-it", "coordinator"], ["docs", "coordinator"]]);
    // In one go, so no button shows for a moment on what is under way already.
    const at = w.types().indexOf("agent-message");
    expect(w.types().slice(at, at + 4)).toEqual(["agent-message", "suggestion-done", "suggestion-done", "suggestion-done"]);
  });

  it("leaves what could not start as a card, with what builds on it", async () => {
    const w = await working();
    w.hooks.startThread = async () => {
      throw new Error("This repository has no commits yet.");
    };
    w.agent.onSend = wants({ type: "start-task", name: "A", task: "a" }, { type: "start-task", name: "B", task: "b", after: "A" });
    await w.chat.ask("Do it");
    await w.idle();
    expect(suggestions(w.heard)).toHaveLength(2);
    expect(taken(w.heard)).toEqual([]);
    expect(w.seen.failed).toHaveLength(2);
    await expect(w.chat.take(suggestions(w.heard)[1]!.id)).rejects.toThrow("Start “A” first");
  });

  it("is told when a task is done, with all it said, and follows up", async () => {
    const w = await working();
    const t = await w.ws.threads!.create({ name: "Find it", agent: "codex", place: "read-only" });
    const long = `Two places. ${"x".repeat(1000)}`;
    await w.ws.threads!.record(t.id, [{ type: "agent-message", payload: { itemId: "1", text: long } }]);
    w.agent.onSend = wants({ type: "start-task", name: "Fix it", task: "Fix both" });
    await w.chat.report({ id: t.id, name: t.name, status: "completed" });
    await w.idle();
    expect(w.types()).toEqual(["threads-finished", "session-started", "agent-message", "suggestion-done", "turn-complete"]);
    expect(w.agent.last.sent[0]).toMatch(/<finished-tasks>\n\{"id":"find-it","name":"Find it","ended":"done","said":"Two places\. x{1000}"\}\n<\/finished-tasks>$/);
    expect(w.ws.threads!.has("fix-it")).toBe(true);
  });

  it("hears of what finished while it was answering once it is done, all at once, after the user's message", async () => {
    const w = await working();
    w.agent.onSend = () => undefined;
    await w.chat.ask("one");
    await w.chat.report({ id: "a", name: "A", status: "completed" });
    await w.chat.report({ id: "b", name: "B", status: "failed" });
    const asked = w.chat.ask("two");
    w.agent.last.end();
    await asked;
    expect(w.types()).not.toContain("threads-finished");
    w.agent.onSend = (s) => s.end();
    w.agent.last.end();
    await w.until(() => w.types().includes("threads-finished"));
    await w.idle();
    expect(lastOf(w.heard, "threads-finished").payload.threads.map((t) => t.name)).toEqual(["A", "B"]);
  });

  it("waits for a click before following up in an existing folder task", async () => {
    const w = await working();
    const t = await w.ws.threads!.create({ name: "Direct", agent: "codex", place: "folder" });
    w.agent.onSend = wants({ type: "message-task", taskId: t.id, text: "Edit again" });
    await w.chat.report({ id: t.id, name: t.name, status: "completed" });
    await w.idle();
    expect(w.seen.messages).toEqual([]);
    await w.chat.take(suggestions(w.heard)[0]!.id);
    expect(w.seen.messages).toEqual([[t.id, "Edit again"]]);
  });

  it("checks with the user after three follow-ups in a row, and never edits their folder on its own", async () => {
    const w = await working();
    let n = 0;
    w.agent.onSend = (s) => wants({ type: "start-task", name: `Step ${++n}`, task: "Go on" })(s);
    for (let i = 0; i < 4; i++) {
      await w.chat.report({ id: "a", name: "A", status: "completed" });
      await w.idle();
    }
    expect(taken(w.heard)).toHaveLength(3);
    expect(w.agent.last.sent.at(-1)).toContain("check with them now");
    await w.chat.ask("Go on");
    await w.idle();
    expect(taken(w.heard)).toHaveLength(4);
    w.agent.onSend = wants({ type: "start-task", name: "Mine", task: "Edit", where: "folder" });
    await w.chat.report({ id: "a", name: "A", status: "completed" });
    await w.idle();
    expect(w.ws.threads!.has("mine")).toBe(false);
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
    await w.ws.memory.writeSection("Notes", "- Mine", "user");
    await remember(w, [
      { heading: "conventions", body: "- Use pnpm" },
      { heading: "Goals", body: "- Ours", reason: "You said so" },
      { heading: "Release", body: "- Fridays" },
      { heading: "Notes", body: "- Mine\n- Ours" },
    ]);
    expect(lastOf(w.heard, "agent-message").payload.memory).toMatchObject([
      { heading: "Conventions", applied: true },
      { heading: "Goals", applied: false, undo: null },
      { heading: "Release", applied: true, undo: { before: null, after: "- Fridays" } },
      { heading: "Notes", applied: true, undo: { before: "- Mine", by: "user" } },
    ]);
    // Something was added to it, but it is still the user's.
    expect((await w.ws.memory.view()).sections.find((s) => s.heading === "Notes")).toMatchObject({ body: "- Mine\n- Ours", updatedBy: "user" });
    expect(await body(w, "Conventions")).toBe("- Use pnpm");
    expect(await body(w, "Goals")).toBe("- Mine");
    expect((await w.ws.memory.view()).proposals).toMatchObject([{ heading: "Goals", after: "- Ours", reason: "You said so", by: "coordinator" }]);
    // Saying the same again is not a change.
    await remember(w, [{ heading: "Conventions", body: "- Use pnpm" }]);
    expect(lastOf(w.heard, "agent-message").payload.memory).toEqual([]);
  });

  it("takes a change back, tells the coordinator, and leaves alone what changed since", async () => {
    const w = await open();
    await remember(w, [{ heading: "Release", body: "- Fridays" }, { heading: "Notes", body: "- One" }]);
    const [release, notes] = lastOf(w.heard, "agent-message").payload.memory;
    await w.chat.undoMemory(release!.undo!.id);
    expect(await body(w, "Release")).toBeUndefined();
    expect(lastOf(w.heard, "memory-undone").payload).toEqual({ changeId: release!.undo!.id });
    await w.ws.memory.writeSection("Notes", "- Two", "user");
    await expect(w.chat.undoMemory(notes!.undo!.id)).rejects.toThrow(/Notes has changed since/);
    await remember(w, []);
    expect(w.agent.last.sent.at(-1)).toContain("undid your last change to Release");
    await remember(w, []);
    expect(w.agent.last.sent.at(-1)).not.toContain("undid your last change");
  });

  it("waits for the user's OK every time when they want it to", async () => {
    const w = await open();
    w.settings.autoMemory = false;
    await remember(w, [{ heading: "Release", body: "- Fridays" }]);
    expect(await body(w, "Release")).toBeUndefined();
    const [proposal] = (await w.ws.memory.view()).proposals;
    await w.ws.memory.acceptProposal(proposal!.id);
    expect(await body(w, "Release")).toBe("- Fridays");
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
    expect(lastOf(w.heard, "agent-message").payload.text).toMatch(/^Saved\.\n\n\(Part of this reply did not work/);
    expect(w.seen.logged.at(-1)).toContain('{"heading":"","body":""}');
    // The coordinator hears of it too, once, so it can put it right.
    w.agent.onSend = (s) => s.end();
    await w.chat.ask("what happened?");
    await w.idle();
    expect(w.agent.last.sent.at(-1)).toContain('could not be used, and nothing came of it: {"heading":"","body":""}');
    await w.chat.ask("and now?");
    await w.idle();
    expect(w.agent.last.sent.at(-1)).not.toContain("could not be used");
  });
});

describe("when the plan runs out", () => {
  afterEach(() => void vi.useRealTimers());
  const HOUR = 60 * 60_000;
  const inAnHour = () => new Date(Date.now() + HOUR).toISOString();
  const later = (ms: number) => vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });
  const pause = () => new Promise((r) => setTimeout(r, 50));

  it("answers after the reset by itself, once, with the question and word to go on", async () => {
    const w = await open();
    w.agent.onSend = (s) => s.runOut(inAnHour());
    await w.chat.ask("What broke the build?");
    await w.idle();
    expect(w.chat.limit()?.resumesAt).not.toBeNull();
    // Nothing to come back for yet.
    expect(w.chat.unseen()).toEqual([]);
    await w.chat.goOn("app");
    expect(w.agent.last.sent).toHaveLength(1);

    const other = await windowOn(path.dirname(w.file), null, new FakeAgent(), "two");
    later(HOUR + 60_000);
    w.agent.onSend = other.agent.onSend = (s) => {
      s.say("The lexer did.");
      s.end();
    };
    await Promise.all([w.chat.goOn("app"), other.chat.goOn("app")]);
    await w.until(async () => (await w.chat.sync(), w.types().includes("agent-message") && !w.chat.state().running));
    await Promise.all([w.chat.goOn("app"), other.chat.goOn("app")]);
    await pause();
    await w.chat.sync();
    expect(w.types().filter((t) => t !== "session-started")).toEqual(["user-message", "turn-complete", "resumed", "agent-message", "turn-complete"]);
    const [message] = [...w.agent.sessions, ...other.agent.sessions].flatMap((s) => s.sent).slice(1);
    expect(message).toMatch(/usage limit that stopped your last turn has reset[\s\S]*\n\nWhat broke the build\?$/);
    expect(w.chat.unseen()).toEqual([[]]);
    expect([w.seen.failed, other.seen.failed]).toEqual([[], []]);
  });

  it("does not when the user says so, or asks something else", async () => {
    const w = await open();
    w.agent.onSend = (s) => s.runOut(inAnHour());
    await w.chat.ask("One");
    await w.idle();
    await w.chat.setAutoResume(false);
    later(HOUR + 60_000);
    await w.chat.goOn("app");
    expect(w.agent.last.sent).toHaveLength(1);
    // Their click still does it.
    w.agent.onSend = (s) => (s.say("Yes."), s.end());
    await w.chat.goOn("user");
    await w.idle();
    expect(w.types().at(-3)).toBe("resumed");
    expect(w.chat.limit()).toBeNull();
  });

  it("hears of them in another window too, once, when the first has closed", async () => {
    const one = await open(tempRepo());
    const t = await one.ws.threads!.create({ name: "Fix login", agent: "codex" });
    one.agent.onSend = (s) => s.runOut(inAnHour());
    await one.chat.ask("One");
    await one.idle();
    await one.chat.report({ id: t.id, name: t.name, status: "completed" });
    await expect.poll(async () => (await one.chat.sync(), one.types().includes("news"))).toBe(true);
    await one.chat.dispose("closed");

    later(HOUR + 60_000);
    const two = await windowOn(path.dirname(one.file), null, new FakeAgent(), "two");
    two.agent.onSend = (s) => (s.say("Fine.", `m${s.sent.length}`), s.end());
    await two.chat.sync();
    await two.chat.goOn("app");
    await two.until(() => two.types().includes("threads-finished") && !two.chat.state().running);
    await two.idle();
    expect(two.chat.hasNews()).toBe(false);
    await two.chat.goOn("app");
    await pause();
    // What the user had asked comes first.
    expect(two.types().filter((x) => ["resumed", "threads-finished"].includes(x))).toEqual(["resumed", "threads-finished"]);
  });

  it("keeps news to itself for as long as the user's question waits for their word", async () => {
    const w = await open(tempRepo());
    const t = await w.ws.threads!.create({ name: "Fix login", agent: "codex" });
    w.agent.onSend = (s) => s.runOut(inAnHour());
    await w.chat.ask("One");
    await w.idle();
    await w.chat.setAutoResume(false);
    await w.chat.report({ id: t.id, name: t.name, status: "completed" });
    later(HOUR + 60_000);
    await w.chat.sync();
    await w.chat.goOn("app");
    await pause();
    expect([w.agent.last.sent.length, w.chat.limit() !== null, w.chat.hasNews()]).toEqual([1, true, true]);
    w.agent.onSend = (s) => (s.say("Fine.", `m${s.sent.length}`), s.end());
    await w.chat.goOn("user");
    await w.until(() => w.types().includes("threads-finished") && !w.chat.state().running);
    expect(w.chat.hasNews()).toBe(false);
  });

  it("does not keep trying every few seconds when the agent is not ready", async () => {
    const w = await open();
    w.agent.onSend = (s) => s.runOut(inAnHour());
    await w.chat.ask("One");
    await w.idle();
    await w.chat.dispose("closed");
    later(HOUR + 60_000);
    const agent = new FakeAgent();
    let looked = 0;
    agent.detect = async () => (looked++, { ...(await new FakeAgent().detect()), state: "signed-out" as never, message: "Codex is signed out." });
    const next = await windowOn(path.dirname(w.file), null, agent, "two");
    await next.chat.sync();
    for (let i = 0; i < 4; i++) await next.chat.goOn("app");
    expect(looked).toBe(1);
    later(5 * 60_000 + 1000);
    await next.chat.goOn("app");
    expect(looked).toBe(2);
  });

  it("hears of tasks that finished meanwhile once there is more", async () => {
    const w = await open(tempRepo());
    const t = await w.ws.threads!.create({ name: "Fix login", agent: "codex" });
    w.agent.onSend = (s) => s.runOut(inAnHour());
    await w.chat.ask("One");
    await w.idle();
    await w.chat.report({ id: t.id, name: t.name, status: "completed" });
    await pause();
    expect([w.agent.last.sent.length, w.chat.hasNews()]).toEqual([1, true]);

    later(HOUR + 60_000);
    w.agent.onSend = (s) => (s.say("Fine.", `m${s.sent.length}`), s.end());
    await w.chat.goOn("app");
    await w.until(() => w.types().includes("threads-finished") && !w.chat.state().running);
    await w.idle();
    expect(w.agent.last.sent).toHaveLength(3);
    expect(w.agent.last.sent[2]).toContain("<finished-tasks>");
    expect(w.chat.hasNews()).toBe(false);
  });
});
