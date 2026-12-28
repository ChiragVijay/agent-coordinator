import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import { type Signs, watchForCodex } from "../src/readyWatch";

describe("Noticing that Codex is ready", () => {
  const state = new vscode.EventEmitter<vscode.WindowState>();
  const ended = new vscode.EventEmitter<vscode.TerminalShellExecutionEndEvent>();
  const signs: Signs = { onDidChangeWindowState: state.event, onDidEndTerminalShellExecution: ended.event };
  const focus = (focused: boolean, active = focused) => state.fire({ focused, active });
  const ran = (value: string) => ended.fire({ execution: { commandLine: { value } } } as unknown as vscode.TerminalShellExecutionEndEvent);
  let missing: boolean;
  let looks: number;
  let watch: vscode.Disposable;

  beforeEach(() => {
    missing = true;
    looks = 0;
    watch = watchForCodex(() => missing, () => void looks++, signs);
    // Wherever the test window's own focus is, it starts from here.
    focus(false);
  });
  afterEach(() => watch.dispose());

  it("looks once when the user comes back to the window", () => {
    focus(true);
    assert.equal(looks, 1);
    // Idle, and at work again: the user was here all along.
    focus(true, false);
    focus(true);
    assert.equal(looks, 1);
    focus(false);
    assert.equal(looks, 1);
    focus(true);
    assert.equal(looks, 2);
  });

  it("looks when a command about Codex ends in a terminal, and after no other", () => {
    ran("pnpm test");
    assert.equal(looks, 0);
    ran("npm install -g @openai/codex");
    ran("codex login");
    ran("winget install OpenAI.Codex");
    assert.equal(looks, 3);
  });

  it("leaves Codex alone once it can run", () => {
    missing = false;
    focus(true);
    ran("codex login");
    assert.equal(looks, 0);
  });
});
