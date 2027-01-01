import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, promises, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import type { AppState, HostMessage, ThreadEvent } from "@agent-coordinator/core";
import type { AgentCoordinatorApi } from "../src/extension";

const EXTENSION_ID = "chiragvijay.agent-coordinator";

/** The repository the test window has open (made by .vscode-test.mjs). */
function repo(): string {
  const folder = vscode.workspace.workspaceFolders?.[0];
  assert.ok(folder, "the test window should have a folder open");
  return folder.uri.fsPath;
}

/** Same folder? Compared through `path`, so a drive letter's case on Windows does not matter. */
function assertSamePath(actual: string | null | undefined, expected: string): void {
  assert.ok(actual, `expected a path like ${expected}`);
  assert.equal(path.relative(expected, actual), "", `${actual} is not ${expected}`);
}

async function api(): Promise<AgentCoordinatorApi> {
  const ext = vscode.extensions.getExtension<AgentCoordinatorApi>(EXTENSION_ID);
  assert.ok(ext, "the extension should be installed in the test window");
  return ext.isActive ? ext.exports : ext.activate();
}

/** Asks for the state until `ready` accepts it; settings changes reload in the background. */
async function waitFor(
  ac: AgentCoordinatorApi,
  ready: (s: AppState) => boolean,
  show: (s: AppState) => unknown = (s) => s.project,
): Promise<AppState> {
  const until = Date.now() + 20_000;
  for (;;) {
    const state = await ac.snapshot();
    if (ready(state)) return state;
    if (Date.now() > until) assert.fail(`state never became ready: ${JSON.stringify(show(state))}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Sends what starts another turn. The last one is let go of a moment after its task shows as idle, and until then this is refused. */
async function nextTurn(ac: AgentCoordinatorApi, msg: { type: "sendMessage"; id: string; text: string } | { type: "fixConflicts"; id: string }): Promise<void> {
  const said = async () => (await ac.events(msg.id)).filter((e) => e.type === "user-message").length;
  const before = await said();
  for (const end = Date.now() + 20_000; Date.now() < end; ) {
    await ac.receive(msg);
    if ((await said()) > before) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(`${msg.type} never started a turn`);
}

describe("Agent Coordinator in VS Code", () => {
  it("opens the folder's project, with worktrees going next to the repository", async () => {
    const state = await waitFor(await api(), (s) => s.project !== null);
    assert.equal(state.repo.ok, true);
    const name = path.basename(repo());
    assertSamePath(state.project?.worktrees?.path, path.join(path.dirname(repo()), `${name}.worktrees`));
    assert.equal(state.project?.worktrees?.label, path.join("..", `${name}.worktrees`));
  });

  it("creates a thread in its own worktree", async () => {
    const ac = await api();
    await ac.receive({ type: "createThread", name: "Try the new parser", agent: "codex" });
    const state = await ac.snapshot();
    const thread = state.threads.find((t) => t.name === "Try the new parser");
    assert.ok(thread, "the thread should exist");
    assert.equal(thread.branch, "ac/try-the-new-parser");
    assertSamePath(thread.worktreePath, path.join(`${repo()}.worktrees`, "try-the-new-parser"));
    assert.ok(existsSync(path.join(thread.worktreePath!, "README.md")), "the worktree should hold the repository's files");
  });

  it("says why a task that is started now has to wait for another window", async () => {
    const ac = await api();
    const live = path.join((await ac.snapshot()).project!.root, "live");
    mkdirSync(live, { recursive: true });
    const lease = path.join(live, "_folder.json");
    writeFileSync(lease, JSON.stringify({ pid: 1, host: "another-machine", window: "another", at: new Date().toISOString() }));
    const posted: HostMessage[] = [];
    const sub = ac.onDidPost((m) => void posted.push(m));
    try {
      await ac.receive({ type: "createThread", name: "Edit here", agent: "codex", place: "folder", task: "hello" });
      const id = (await ac.snapshot()).threads.find((t) => t.name === "Edit here")!.id;
      posted.length = 0;
      await ac.receive({ type: "startThread", id });
      await new Promise((r) => setTimeout(r, 200));
      const errors = () => posted.flatMap((m) => (m.type === "error" ? [m.message] : []));
      const taken = "A task in another VS Code window is working in your folder. This one starts when that is done.";
      assert.deepEqual(errors(), [taken]);
      // Also when the task is being tried already, as the queue does by itself.
      posted.length = 0;
      await Promise.all([ac.receive({ type: "startThread", id }), ac.receive({ type: "startThread", id })]);
      assert.deepEqual(errors(), [taken, taken]);
      // What it is doing is told a moment later.
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(posted.flatMap((m) => (m.type === "activity" && m.threadId === id ? [m.text] : [])).at(-1), null);
      assert.ok((await ac.snapshot()).threads.find((t) => t.id === id)!.queued, "it should still be waiting");
      await ac.receive({ type: "takeBack", id });
      const thread = (await ac.snapshot()).threads.find((t) => t.id === id)!;
      assert.deepEqual([thread.queued, thread.takenBack], [null, true]);
      assert.deepEqual(posted.flatMap((m) => (m.type === "takenBack" ? [[m.threadId, m.text]] : [])), [[id, "hello"]]);
      await ac.receive({ type: "archiveThread", id });
    } finally {
      sub.dispose();
      rmSync(lease, { force: true });
    }
  });

  it("opens a thread's changes in the diff editor, one file at a line or all of them", async () => {
    const ac = await api();
    const thread = (await ac.snapshot()).threads.find((t) => t.name === "Try the new parser");
    assert.ok(thread?.worktreePath);
    const added = path.join(thread.worktreePath, "added.txt");
    writeFileSync(added, "one\ntwo\nthree\n");
    try {
      const tab = async (label: RegExp) => {
        for (let i = 0; i < 100; i++) {
          const active = vscode.window.tabGroups.activeTabGroup.activeTab;
          if (active && label.test(active.label)) return active;
          await new Promise((r) => setTimeout(r, 100));
        }
        return assert.fail(`no tab like ${label}: ${vscode.window.tabGroups.activeTabGroup.activeTab?.label}`);
      };
      await ac.receive({ type: "openDiffFile", id: thread.id, path: "added.txt", line: 2 });
      const { input } = await tab(/^added\.txt/);
      assert.ok(input instanceof vscode.TabInputTextDiff);
      assertSamePath(input.modified.fsPath, added);
      assert.equal(vscode.window.activeTextEditor?.selection.active.line, 1);

      await ac.receive({ type: "openDiff", id: thread.id });
      await tab(/^Changes in Try the new parser/);
    } finally {
      await vscode.commands.executeCommand("workbench.action.closeAllEditors");
      rmSync(added);
    }
  });

  it("works in the user's folder without a worktree when asked to", async () => {
    const ac = await api();
    await ac.receive({ type: "createThread", name: "Only looks", agent: "codex", place: "read-only" });
    const thread = (await ac.snapshot()).threads.find((t) => t.name === "Only looks")!;
    assert.deepEqual([thread.place, thread.worktreePath, thread.branch], ["read-only", null, null]);
  });

  it("tells an open thread that Clean up removed its worktree", async () => {
    const ac = await api();
    await ac.receive({ type: "createThread", name: "Nothing left to do", agent: "codex" });
    const id = (await ac.snapshot()).threads.find((t) => t.name === "Nothing left to do")!.id;
    const posted: HostMessage[] = [];
    const sub = ac.onDidPost((m) => posted.push(m));
    try {
      await ac.receive({ type: "cleanUp", ids: [id] });
    } finally {
      sub.dispose();
    }
    const events = posted.flatMap((m) => (m.type === "appendEvents" && m.threadId === id ? m.events : []));
    assert.deepEqual(events.map((e) => e.type), ["worktree-removed"]);
  });

  it("never sends an older state after a newer one", async () => {
    const ac = await api();
    await ac.receive({ type: "createThread", name: "Renamed twice", agent: "codex" });
    const id = (await ac.snapshot()).threads.find((t) => t.name === "Renamed twice")!.id;
    const names: string[] = [];
    const sub = ac.onDidPost((m) => {
      if (m.type === "state") names.push(m.state.threads.find((t) => t.id === id)!.name);
    });
    // The disk is slow just once, while the first of the two states is put together.
    const { readFile } = promises;
    const slow = new Promise<void>((started) => {
      promises.readFile = (async (...args: Parameters<typeof readFile>) => {
        if (String(args[0]).endsWith("memory.md")) {
          promises.readFile = readFile;
          started();
          await new Promise((r) => setTimeout(r, 500));
        }
        return readFile(...args);
      }) as typeof readFile;
    });
    try {
      const first = ac.receive({ type: "renameThread", id, name: "Older" });
      await slow;
      await Promise.all([first, ac.receive({ type: "renameThread", id, name: "Newer" })]);
    } finally {
      promises.readFile = readFile;
      sub.dispose();
    }
    assert.equal(names.at(-1), "Newer", `the states arrived as ${names.join(", ")}`);
  });

  it("tells every page that a merge is under way, and does not start it twice", async () => {
    const ac = await api();
    await ac.receive({ type: "createThread", name: "Merged once", agent: "codex" });
    const t = (await ac.snapshot()).threads.find((x) => x.name === "Merged once")!;
    writeFileSync(path.join(t.worktreePath!, "once.txt"), "once\n");
    const posted: HostMessage[] = [];
    const sub = ac.onDidPost((m) => posted.push(m));
    const merge = { type: "mergeThread", id: t.id, strategy: "squash", message: "Merge once", tidy: true };
    try {
      await Promise.all([ac.receive(merge), ac.receive(merge)]);
    } finally {
      sub.dispose();
    }
    const merging = posted.flatMap((m) => (m.type === "state" ? [m.state.merging.includes(t.id)] : []));
    assert.ok(merging.includes(true), "no state said that it was merging");
    assert.equal((await ac.snapshot()).merging.length, 0);
    assert.equal(posted.filter((m) => m.type === "mergeResult" && m.result.ok).length, 1);
    assert.ok(posted.some((m) => m.type === "error" && /being merged already/.test(m.message)));
  });

  it("keeps saying that a merge failed, with what git said, until the user is done with the thread", async () => {
    const ac = await api();
    await ac.receive({ type: "createThread", name: "Not merged", agent: "codex" });
    const t = (await ac.snapshot()).threads.find((x) => x.name === "Not merged")!;
    const hook = path.join(repo(), ".git", "hooks", "pre-commit");
    mkdirSync(path.dirname(hook), { recursive: true });
    writeFileSync(path.join(t.worktreePath!, "no.txt"), "no\n");
    writeFileSync(hook, "#!/bin/sh\necho 'one.ts:1 no-var'\nexit 1\n", { mode: 0o755 });
    try {
      await ac.receive({ type: "mergeThread", id: t.id, strategy: "squash", message: "No", tidy: true });
    } finally {
      rmSync(hook);
    }
    const { mergeFailed, merging, repo: r } = await ac.snapshot();
    assert.deepEqual(merging, []);
    assert.match(mergeFailed[t.id]?.output ?? "", /one\.ts:1 no-var/);
    assert.match(ac.badge()?.tooltip ?? "", /1 task with a failed merge/);
    assert.equal(r.ok && r.empty, false);
    await ac.receive({ type: "markDone", id: t.id, done: true });
    const settled = await ac.snapshot();
    assert.equal(settled.mergeFailed[t.id], undefined);
    assert.doesNotMatch(ac.badge()?.tooltip ?? "", /failed merge/);
    assert.equal(settled.threads.find((x) => x.id === t.id)?.markedDone, true);
    await ac.receive({ type: "markDone", id: t.id, done: false });
    assert.deepEqual((await ac.snapshot()).mergeFailed[t.id], mergeFailed[t.id]);
    await ac.receive({ type: "archiveThread", id: t.id });
  });

  it("saves what the Settings page changes, and leaves nothing behind when it goes back to the default", async () => {
    const ac = await api();
    const config = () => vscode.workspace.getConfiguration("agentCoordinator");
    const none = { model: null, effort: null };
    const usual = (await ac.snapshot()).settings;
    assert.deepEqual(usual, { theme: "auto", coordinatorModel: none, startTasks: true, taskModel: none, tasksAtOnce: 5, autoMemory: true, removeAfterMerge: true, autoResume: true });
    const changed = { theme: "nord" as const, coordinatorModel: { model: "some-model", effort: "high" }, startTasks: false, tasksAtOnce: 2, autoMemory: false, removeAfterMerge: false, autoResume: false };
    try {
      await ac.receive({ type: "saveSettings", settings: changed });
      assert.deepEqual([config().get("coordinator.model"), config().get("coordinator.reasoning"), config().get("tasks.atOnce")], ["some-model", "high", 2]);
      assert.deepEqual((await ac.snapshot()).settings, { ...usual, ...changed });
    } finally {
      await ac.receive({ type: "saveSettings", settings: usual });
    }
    for (const key of ["coordinator.model", "coordinator.startTasks", "tasks.atOnce"]) assert.equal(config().inspect(key)?.globalValue, undefined, key);

    const mine = { model: "other-model", effort: null };
    await ac.receive({ type: "createThread", name: "With its own model", agent: "codex", model: mine });
    const find = async () => (await ac.snapshot()).threads.find((t) => t.name === "With its own model")!;
    assert.deepEqual((await find()).model, mine);
    await ac.receive({ type: "setThreadModel", id: (await find()).id, model: null });
    assert.equal((await find()).model, null);
  });

  it("saves a memory edit to memory.md and marks it as the user's", async () => {
    const ac = await api();
    await ac.receive({ type: "saveSection", heading: "Goals", body: "- Ship the parser" });
    const state = await ac.snapshot();
    const goals = state.memory.sections.find((s) => s.heading === "Goals");
    assert.equal(goals?.body, "- Ship the parser");
    assert.equal(goals?.updatedBy, "user");
    const file = readFileSync(path.join(state.project!.root, "memory.md"), "utf8");
    assert.match(file, /## Goals\r?\n\r?\n- Ship the parser/);
  });

  it("puts new worktrees in the folder the setting names", async () => {
    const ac = await api();
    const folder = vscode.workspace.workspaceFolders![0]!;
    const config = vscode.workspace.getConfiguration("agentCoordinator", folder.uri);
    await config.update("worktreesFolder", ".trees", vscode.ConfigurationTarget.WorkspaceFolder);
    try {
      const state = await waitFor(ac, (s) => s.project?.worktrees?.label === ".trees");
      assertSamePath(state.project?.worktrees?.path, path.join(repo(), ".trees"));
    } finally {
      await config.update("worktreesFolder", undefined, vscode.ConfigurationTarget.WorkspaceFolder);
    }
  });

  it("keeps one project per repository, shared by every window on it", async () => {
    const state = await waitFor(await api(), (s) => s.project !== null);
    const root = state.project!.root;
    // Under the extension's global storage, named for the repository, not for this window.
    assert.equal(path.basename(path.dirname(root)), "projects");
    assert.match(path.basename(root), /^sample-app-[0-9a-f]{12}$/);
  });

  it("opens a project kept in the repository again", async () => {
    const ac = await api();
    const before = (await waitFor(ac, (s) => s.project !== null)).project!.root;
    const config = vscode.workspace.getConfiguration("agentCoordinator", vscode.workspace.workspaceFolders![0]!.uri);
    const errors: string[] = [];
    const sub = ac.onDidPost((m) => void (m.type === "error" && errors.push(m.message)));
    await config.update("storage", "repo", vscode.ConfigurationTarget.WorkspaceFolder);
    try {
      const inRepo = (s: AppState) => path.basename(s.project?.root ?? "") === ".coordinator";
      await waitFor(ac, inRepo);
      // On Windows, VS Code and git write the drive letter differently. It is one folder all the same.
      await ac.receive({ type: "refresh" });
      assert.deepEqual(errors, []);
      assert.ok(inRepo(await ac.snapshot()));
    } finally {
      sub.dispose();
      await config.update("storage", undefined, vscode.ConfigurationTarget.WorkspaceFolder);
      await waitFor(ac, (s) => s.project?.root === before);
      rmSync(path.join(repo(), ".coordinator"), { recursive: true, force: true });
    }
  });

  it("shows a turn another window is running, and leaves it to that window", async () => {
    const ac = await api();
    const name = "Busy in another window";
    await ac.receive({ type: "createThread", name, agent: "codex" });
    let state = await ac.snapshot();
    const root = state.project!.root;
    const id = state.threads.find((t) => t.name === name)!.id;
    const log = path.join(root, "threads", `${id}.jsonl`);
    const line = (type: string, payload: unknown) =>
      `${JSON.stringify({ v: 1, ts: new Date().toISOString(), threadId: id, type, payload })}\n`;

    // Another window takes the thread's lease and starts a turn on it.
    mkdirSync(path.join(root, "live"), { recursive: true });
    const lease = path.join(root, "live", `${id}.json`);
    writeFileSync(lease, JSON.stringify({ pid: process.pid, host: os.hostname(), window: "another-window", at: new Date().toISOString() }));
    appendFileSync(log, line("turn-started", { turnId: "elsewhere-1" }));
    // Reopening the project here must not mark that turn interrupted.
    await ac.receive({ type: "refresh" });
    state = await waitFor(ac, (s) => s.elsewhere.includes(id), (s) => s.elsewhere);
    assert.equal(state.threads.find((t) => t.id === id)?.status, "running");

    const errors: string[] = [];
    const sub = ac.onDidPost((m) => {
      if (m.type === "error") errors.push(m.message);
    });
    try {
      await ac.receive({ type: "interruptTurn", id });
      await ac.receive({ type: "archiveThread", id });
    } finally {
      sub.dispose();
    }
    assert.ok(errors.some((e) => /another VS Code window/.test(e)), `expected a refusal: ${errors.join(" | ")}`);
    assert.ok(!(await ac.events(id)).some((e) => e.type === "turn-complete"), "this window should not end the other's turn");

    // The other window finishes; this one picks that up without a reload.
    appendFileSync(log, line("agent-message", { itemId: "m1", text: "Done over there" }));
    appendFileSync(log, line("turn-complete", { turnId: "elsewhere-1", status: "completed", error: null }));
    rmSync(lease, { force: true });
    state = await waitFor(
      ac,
      (s) => s.threads.find((t) => t.id === id)?.status === "idle" && !s.elsewhere.includes(id),
      (s) => s.threads.find((t) => t.id === id),
    );
    const events = await ac.events(id);
    assert.ok(events.some((e) => e.type === "agent-message" && e.payload.text === "Done over there"));
    assert.ok(!events.some((e) => e.type === "turn-complete" && e.payload.status === "interrupted"));
  });

  describe("with Codex", () => {
    const codex = process.env.AC_TEST_CODEX;
    const settings = () => vscode.workspace.getConfiguration("agentCoordinator");
    const thread = (s: AppState, name: string) => s.threads.find((t) => t.name === name);

    before(async function () {
      if (!codex) this.skip();
      await settings().update("codex.path", codex, vscode.ConfigurationTarget.Global);
    });

    after(async () => {
      await settings().update("codex.path", undefined, vscode.ConfigurationTarget.Global);
    });

    it("finds the agent named in the codex.path setting", async () => {
      const ac = await api();
      await ac.receive({ type: "rescanAgents" });
      const state = await waitFor(ac, (s) => s.agents.some((a) => a.agent === "codex" && a.state === "ready"), (s) => s.agents);
      const status = state.agents.find((a) => a.agent === "codex")!;
      assert.equal(status.version, "9.9.9-fake");
      assert.equal(status.account, "ChatGPT");
      assertSamePath(status.path, codex!);
    });

    it("runs a turn, asks before a command, and merges the work into main", async () => {
      const ac = await api();
      const name = "Codex adds a feature";
      await ac.receive({ type: "createThread", name, agent: "codex" });
      const id = thread(await ac.snapshot(), name)!.id;

      const posted: HostMessage[] = [];
      const sub = ac.onDidPost((m) => posted.push(m));
      try {
        // An edit inside the thread's worktree goes ahead without a question.
        await ac.receive({ type: "sendMessage", id, text: "Please write feature.txt" });
        let state = await waitFor(ac, (s) => thread(s, name)?.status === "idle" && !!thread(s, name)?.usage, (s) => thread(s, name));
        const t = thread(state, name)!;
        assert.ok(existsSync(path.join(t.worktreePath!, "feature.txt")), "Codex should have written the file in the worktree");
        assert.ok(t.usage && t.usage.total.total > 0, "the thread should show its token use");
        let events: ThreadEvent[] = await ac.events(id);
        const types = events.map((e) => e.type);
        for (const type of ["user-message", "session-started", "turn-started", "file-change", "usage", "turn-complete"]) {
          assert.ok(types.includes(type as ThreadEvent["type"]), `the log should hold a ${type} event: ${types.join(", ")}`);
        }
        assert.ok(posted.some((m) => m.type === "appendEvents"), "the sidebar should be sent new events as they happen");

        // A command waits for the user's answer.
        await nextTurn(ac, { type: "sendMessage", id, text: "Now run the checks" });
        state = await waitFor(ac, (s) => thread(s, name)?.status === "awaiting-approval", (s) => thread(s, name));
        assert.match(thread(state, name)!.note ?? "", /^Wants to run /);
        events = await ac.events(id);
        const ask = events.filter((e) => e.type === "approval-request").at(-1);
        assert.ok(ask && ask.type === "approval-request");
        await ac.receive({ type: "respondApproval", id, requestId: ask.payload.requestId, decision: "allow" });
        state = await waitFor(ac, (s) => thread(s, name)?.status === "idle", (s) => thread(s, name));
        events = await ac.events(id);
        assert.ok(events.some((e) => e.type === "approval-decision" && e.payload.decision === "allow"));
        assert.ok(events.some((e) => e.type === "tool-call" && e.payload.status === "completed"));

        // Review shows the change, and a squash merge lands it on main as one commit.
        posted.length = 0;
        await ac.receive({ type: "loadDiff", id });
        const diff = posted.find((m) => m.type === "diff");
        assert.ok(diff && diff.type === "diff");
        assert.deepEqual(
          diff.diff?.files.map((f) => f.path),
          ["feature.txt"],
          diff.error ?? undefined,
        );

        await ac.receive({
          type: "mergeThread",
          id,
          strategy: "squash",
          message: "Add feature.txt",
          tidy: true,
        });
        const result = posted.find((m) => m.type === "mergeResult");
        assert.ok(result && result.type === "mergeResult", "a merge result should be sent");
        assert.equal(result.result.ok, true, JSON.stringify(result.result));
        assert.equal(readFileSync(path.join(repo(), "feature.txt"), "utf8").replace(/\r\n/g, "\n"), "hello\n");
        state = await ac.snapshot();
        const merged = thread(state, name)!;
        assert.equal(merged.merged?.into, "main");
        assert.equal(merged.worktreePath, null);
        assert.ok(!existsSync(path.join(`${repo()}.worktrees`, id)), "the worktree folder should be gone");
      } finally {
        sub.dispose();
      }
    });

    it("has Codex resolve conflicts on one click, with main brought in for it", async () => {
      const ac = await api();
      const name = "Conflicts";
      await ac.receive({ type: "createThread", name, agent: "codex", task: "Please write feature.txt" });
      const state = await waitFor(ac, (s) => thread(s, name)?.status === "idle" && !!thread(s, name)?.usage, (s) => thread(s, name));
      const t = thread(state, name)!;
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo(), encoding: "utf8" });
      writeFileSync(path.join(t.worktreePath!, "both.txt"), "thread\n");
      writeFileSync(path.join(repo(), "both.txt"), "main\n");
      git("add", "both.txt");
      git("commit", "-qm", "both");
      await nextTurn(ac, { type: "fixConflicts", id: t.id });
      await waitFor(ac, (s) => thread(s, name)?.status === "idle", (s) => thread(s, name));
      const asked = (await ac.events(t.id)).filter((e) => e.type === "user-message").at(-1);
      assert.match(asked?.type === "user-message" ? asked.payload.text : "", /^main has been merged into this task[^]*- both\.txt/);
      assert.match(readFileSync(path.join(t.worktreePath!, "both.txt"), "utf8"), /^<<<<<<< /);
      await ac.receive({ type: "discardThread", id: t.id });
    });

    it("sets up a new worktree as the user chose, before the agent starts, and says so when that fails", async () => {
      const ac = await api();
      writeFileSync(path.join(repo(), ".git", "info", "exclude"), ".env\n");
      writeFileSync(path.join(repo(), ".env"), "TOKEN=1\n");
      const posted: HostMessage[] = [];
      const sub = ac.onDidPost((m) => void posted.push(m));
      const events = (id: string) => ac.events(id).then((all) => all.map((e) => e.type));
      try {
        await ac.receive({ type: "loadSetup" });
        assert.deepEqual(posted.find((m) => m.type === "setup"), { type: "setup", setup: { command: "", files: [] }, suggested: { command: "", files: [".env"] }, answered: false });
        // "No thanks" saves none, and is an answer too.
        posted.length = 0;
        await ac.receive({ type: "saveSetup", setup: {} });
        assert.deepEqual(posted.find((m) => m.type === "setup"), { type: "setup", setup: { command: "", files: [] }, suggested: { command: "", files: [".env"] }, answered: true });
        // A task started before the answer is saved still gets it.
        const saving = ac.receive({ type: "saveSetup", setup: { command: "echo ready", files: [".env"] } });
        await ac.receive({ type: "createThread", name: "Set up", agent: "codex", task: "hello" });
        await saving;
        const state = await waitFor(ac, (s) => thread(s, "Set up")?.said !== null && thread(s, "Set up")?.status === "idle", (s) => thread(s, "Set up"));
        const t = thread(state, "Set up")!;
        assert.equal(readFileSync(path.join(t.worktreePath!, ".env"), "utf8"), "TOKEN=1\n");
        const types = await events(t.id);
        assert.ok(types.indexOf("setup") < types.indexOf("session-started"), types.join(", "));
        await ac.receive({ type: "showSetup", id: t.id });
        assert.ok(vscode.window.terminals.some((x) => x.name === "Setup: Set up"));

        await ac.receive({ type: "saveSetup", setup: { command: "exit 7" } });
        await ac.receive({ type: "createThread", name: "Not set up", agent: "codex", task: "hello" });
        const failed = thread(await waitFor(ac, (s) => thread(s, "Not set up")?.setup === "failed", (s) => thread(s, "Not set up")), "Not set up")!;
        assert.equal(failed.note, "The setup command failed (exit 7).");
        assert.ok(!(await events(failed.id)).includes("session-started"), "the agent should not have started");
        // Neither of these starts it, so it must not say so.
        posted.length = 0;
        await ac.receive({ type: "renameThread", id: failed.id, name: "Not set up yet" });
        await ac.receive({ type: "renameThread", id: failed.id, name: "Not set up" });
        await new Promise((r) => setTimeout(r, 200));
        assert.deepEqual(posted.filter((m) => m.type === "activity" && m.text !== null), []);
        await ac.receive({ type: "startThread", id: failed.id, setup: "skip" });
        await waitFor(ac, (s) => thread(s, "Not set up")?.said !== null && thread(s, "Not set up")?.status === "idle", (s) => thread(s, "Not set up"));
      } finally {
        sub.dispose();
        await ac.receive({ type: "saveSetup", setup: { command: "", files: [] } });
        for (const terminal of vscode.window.terminals) terminal.dispose();
      }
    });

    for (const n of Array.from({ length: 25 }, (_, i) => i + 1)) {
    const old: boolean = false;
    it("pauses a task when the plan runs out, and goes on by itself after the reset " + n + (old ? " (old wait)" : ""), async () => {
      const ac = await api();
      const find = (s: AppState) => s.threads.find((t) => t.name === `Runs out ${n}`);
      await ac.receive({ type: "createThread", name: `Runs out ${n}`, agent: "codex", place: "read-only", task: "limit 3" });
      // The queue is held a moment after the task shows as paused.
      const paused = await waitFor(ac, (s) => !!find(s)?.limited && s.hold !== null, (s) => ({ task: find(s), hold: s.hold }));
      const { id, limited } = find(paused)!;
      assert.ok(limited!.until);
      assert.deepEqual(paused.hold, { until: limited!.until });
      assert.equal(paused.usage?.state, "plan");
      // The reset is in a few seconds, and it is looked for every 20 after a short wait.
      for (const end = Date.now() + 50_000; Date.now() < end && !(await ac.events(id)).some((e) => e.type === "resumed"); ) await new Promise((r) => setTimeout(r, 500));
      const done = await waitFor(ac, (s) => find(s)?.status === "idle" && find(s)?.limited === null, (s) => find(s));
      assert.equal(done.hold, null);
      const events = await ac.events(id);
      assert.deepEqual(events.filter((e) => e.type === "resumed" || e.type === "user-message").map((e) => e.type), ["user-message", "resumed"]);
      assert.equal(events.findLast((e) => e.type === "turn-complete")?.payload.status, "completed");
      await ac.receive({ type: "archiveThread", id });
    });
    }

    it("keeps a working agent through a refresh, and refuses to archive it mid-turn", async () => {
      const ac = await api();
      const name = "Codex takes its time";
      await ac.receive({ type: "createThread", name, agent: "codex" });
      const id = thread(await ac.snapshot(), name)!.id;
      await ac.receive({ type: "sendMessage", id, text: "please wait" });
      await waitFor(ac, (s) => thread(s, name)?.status === "running", (s) => thread(s, name));

      await ac.receive({ type: "refresh" });
      assert.equal(thread(await ac.snapshot(), name)?.status, "running", "a refresh should not stop the agent");

      const errors: string[] = [];
      const sub = ac.onDidPost((m) => {
        if (m.type === "error") errors.push(m.message);
      });
      try {
        await ac.receive({ type: "archiveThread", id });
      } finally {
        sub.dispose();
      }
      assert.match(errors.join(" "), /is working/);
      assert.equal(thread(await ac.snapshot(), name)?.status, "running", "a refused archive should leave the turn alone");

      await ac.receive({ type: "interruptTurn", id });
      const state = await waitFor(ac, (s) => thread(s, name)?.status === "idle", (s) => thread(s, name));
      assert.equal(thread(state, name)?.note, null);
      await ac.receive({ type: "archiveThread", id });
      assert.equal(thread(await ac.snapshot(), name)?.status, "archived");
    });
  });
});
