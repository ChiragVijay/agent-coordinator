import * as assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { AppState } from "@agent-coordinator/core";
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
async function waitFor(ac: AgentCoordinatorApi, ready: (s: AppState) => boolean): Promise<AppState> {
  const until = Date.now() + 15_000;
  for (;;) {
    const state = await ac.snapshot();
    if (ready(state)) return state;
    if (Date.now() > until) assert.fail(`state never became ready: ${JSON.stringify(state.project)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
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
});
