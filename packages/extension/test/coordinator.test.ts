import * as assert from "node:assert/strict";
import { appendFileSync, existsSync } from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { AppState, ChatEvent, HostMessage, WebviewMessage } from "@agent-coordinator/core";
import type { AgentCoordinatorApi } from "../src/extension";

/** The coordinator's chat, driven by the messages the sidebar sends, with the fake Codex behind it. */
describe("the coordinator in VS Code", () => {
  let ac: AgentCoordinatorApi;
  let sub: vscode.Disposable;
  let posted: HostMessage[] = [];
  const config = () => vscode.workspace.getConfiguration("agentCoordinator", vscode.workspace.workspaceFolders![0]!.uri);

  before(async () => {
    const ext = vscode.extensions.getExtension<AgentCoordinatorApi>("chiragvijay.agent-coordinator")!;
    ac = ext.isActive ? ext.exports : await ext.activate();
    sub = ac.onDidPost((m) => void posted.push(m));
    await config().update("codex.path", process.env.AC_TEST_CODEX, vscode.ConfigurationTarget.Global);
    await until((s) => s.project !== null && s.agents[0]?.state === "ready");
  });
  after(async () => {
    sub.dispose();
    await config().update("codex.path", undefined, vscode.ConfigurationTarget.Global);
  });
  beforeEach(() => {
    posted = [];
  });

  const send = (msg: WebviewMessage) => ac.receive(msg);
  async function until(ready: (s: AppState) => boolean): Promise<AppState> {
    const end = Date.now() + 20_000;
    for (;;) {
      const state = await ac.snapshot();
      if (ready(state)) return state;
      if (Date.now() > end) assert.fail(`never ready: ${JSON.stringify([state.chat, state.agents, state.threads])}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  /** The chat as a view that just opened gets it. */
  async function chat(): Promise<ChatEvent[]> {
    posted = [];
    await send({ type: "loadChat" });
    return posted.flatMap((m) => (m.type === "chat" ? m.events : []));
  }
  async function ask(text: string): Promise<ChatEvent[]> {
    await send({ type: "askCoordinator", text });
    await until((s) => !s.chat.running);
    return chat();
  }
  /** What was said in a thread, once its agent has answered. */
  async function said(id: string): Promise<string[]> {
    for (;;) {
      const log = await ac.events(id);
      if (log.some((e) => e.type === "turn-complete")) {
        return log.flatMap((e) => (e.type === "user-message" || e.type === "agent-message" ? [e.payload.text] : []));
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  async function waitForEvent(test: (e: ChatEvent) => boolean): Promise<void> {
    const end = Date.now() + 20_000;
    while (!(await chat()).some(test)) {
      if (Date.now() > end) assert.fail(`never happened: ${JSON.stringify(await chat())}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  const errors = () => posted.flatMap((m) => (m.type === "error" ? [m.message] : []));
  const reply = (events: ChatEvent[]) => events.flatMap((e) => (e.type === "agent-message" ? [e.payload] : [])).at(-1)!;

  it("streams an answer, and is still there after a refresh", async () => {
    await send({ type: "askCoordinator", text: "say: Nobody is working yet." });
    await until((s) => !s.chat.running);
    assert.ok(posted.some((m) => m.type === "chatDelta"), "the answer should stream");
    const events = await chat();
    assert.deepEqual(events.map((e) => e.type), ["user-message", "session-started", "agent-message", "usage", "turn-complete"]);
    assert.equal(reply(events).text, "Nobody is working yet.");
    await send({ type: "refresh" });
    assert.deepEqual(await chat(), events);
  });

  it("suggests, starts a task on a click and no sooner, and keeps the memory", async () => {
    await send({ type: "saveSection", heading: "Goals", body: "- Ship the parser" });
    await send({ type: "saveSettings", settings: { startTasks: false } });
    const threads = (await ac.snapshot()).threads.length;
    const actions = {
      do: [{ type: "start-task", name: "Write the docs", task: "say: Docs are done." }],
      memory: [
        { heading: "Conventions", body: "- Use pnpm" },
        { heading: "Goals", body: "- Ship everything" },
      ],
    };
    const answer = reply(await ask(`say: One thread.\n\n\`\`\`coordinator\n${JSON.stringify(actions)}\n\`\`\``));
    assert.equal(answer.text, "One thread.");
    assert.deepEqual(answer.memory.map((m) => [m.heading, m.applied]), [["Conventions", true], ["Goals", false]]);
    let state = await ac.snapshot();
    assert.equal(state.threads.length, threads);
    assert.equal(state.memory.sections.find((s) => s.heading === "Goals")?.body, "- Ship the parser");
    const proposal = state.memory.proposals.find((p) => p.heading === "Goals")!;
    assert.equal(proposal.after, "- Ship everything");
    await send({ type: "dismissProposal", id: proposal.id });

    const [suggestion] = answer.suggestions;
    await Promise.all([1, 2].map(() => send({ type: "takeSuggestion", id: suggestion!.id })));
    assert.deepEqual(await said("write-the-docs"), ["say: Docs are done.", "Docs are done."]);
    state = await ac.snapshot();
    assert.equal(state.threads.length, threads + 1);
    assert.equal(state.memory.proposals.length, 0);
    assert.ok((await chat()).some((e) => e.type === "suggestion-done" && e.payload.threadId === "write-the-docs"));
    // It hears that the task is done, and the user can take back what it remembered.
    await until((s) => !s.chat.running);
    await waitForEvent((e) => e.type === "threads-finished");
    await until((s) => !s.chat.running);
    await send({ type: "undoMemory", id: answer.memory[0]!.undo!.id });
    assert.deepEqual(errors(), []);
    assert.equal((await ac.snapshot()).memory.sections.find((s) => s.heading === "Conventions")?.body, "");
    await send({ type: "saveSettings", settings: { startTasks: true } });
  });

  it("starts the work itself, one after another when there is one slot, and hears of each", async () => {
    await send({ type: "saveSettings", settings: { tasksAtOnce: 1 } });
    try {
      const work = ["First job", "Second job"].map((name) => ({ type: "start-task", name, task: `say: ${name} done.`, where: "read-only" }));
      const events = await ask(`say: On it.\n\n\`\`\`coordinator\n${JSON.stringify({ do: work })}\n\`\`\``);
      assert.equal(events.filter((e) => e.type === "suggestion-done" && e.payload.by === "coordinator").length, 2);
      assert.deepEqual(await said("second-job"), ["say: Second job done.", "Second job done."]);
      const [first, second] = await Promise.all(["first-job", "second-job"].map((id) => ac.events(id)));
      const at = (log: typeof first, type: string) => Date.parse(log!.find((e) => e.type === type)!.ts);
      assert.ok(at(second, "user-message") >= at(first, "turn-complete"), "the second started before the first was done");
      await waitForEvent((e) => e.type === "threads-finished" && e.payload.threads.some((t) => t.id === "second-job"));
      await until((s) => !s.chat.running);
    } finally {
      await send({ type: "saveSettings", settings: { tasksAtOnce: 5 } });
    }
  });

  it("counts an answer nobody has seen on the icon, until it is seen in any window", async () => {
    const news = () => /(\d+) new messages? from the coordinator/.exec(ac.badge()?.tooltip ?? "")?.[1] ?? null;
    const counts = async (n: string | null) => {
      for (const end = Date.now() + 20_000; news() !== n; ) {
        if (Date.now() > end) assert.fail(`the badge is ${JSON.stringify(ac.badge())}, not ${n}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    await ask("say: Here you are.");
    await counts("1");
    // A page that shows the conversation in a sidebar that is not there has not been seen by anyone.
    await send({ type: "showsChat", shows: true });
    await send({ type: "refresh" });
    await counts("1");
    await send({ type: "showsChat", shows: false });
    const log = path.join((await ac.snapshot()).project!.root, "chat.jsonl");
    appendFileSync(log, `${JSON.stringify({ v: 1, ts: new Date().toISOString(), type: "seen", payload: {} })}\n`);
    await counts(null);
    assert.ok(!(await chat()).some((e) => e.type === "seen"), "the views have nothing to show for it");
  });

  it("creates a thread with its first message, and lands in it", async () => {
    await send({ type: "createThread", agent: "codex", task: "say: On it." });
    const opened = posted.flatMap((m) => (m.type === "openThread" ? [m.id] : []));
    assert.equal(opened.length, 1);
    assert.deepEqual(await said(opened[0]!), ["say: On it.", "On it."]);
    assert.deepEqual(errors(), []);
  });

  it("gives its agent no way to write", async () => {
    const { started, turn } = JSON.parse(reply(await ask("show settings")).text);
    assert.equal(started.sandbox, "read-only");
    assert.equal(turn.approvalPolicy, "never");
    await ask("write coordinator-made-this.txt");
    assert.ok(!existsSync(path.join(vscode.workspace.workspaceFolders![0]!.uri.fsPath, "coordinator-made-this.txt")));
  });

  it("gets a fresh start on Restart, and keeps the conversation", async () => {
    const before = await chat();
    await send({ type: "restartCoordinator" });
    const after = await chat();
    assert.deepEqual(after.slice(0, -1), before);
    assert.equal(after.at(-1)?.type, "restarted");
    assert.ok((await ask("say: Hello again.")).filter((e) => e.type === "session-started").length > 1);
  });
});
