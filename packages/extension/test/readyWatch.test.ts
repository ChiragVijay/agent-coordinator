import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import { type Signs, watchForCodex } from "../src/readyWatch";

describe("Noticing that Codex is ready", () => {
  const state = new vscode.EventEmitter<vscode.WindowState>();
  const ended = new vscode.EventEmitter<vscode.TerminalShellExecutionEndEvent>();
  const signs: Signs = { onDidChangeWindowState: state.event, onDidEndTerminalShellExecution: ended.event };
  let missing: boolean;
  let looking: Promise<void> | null;
  let looks: number;
  let watch: vscode.Disposable;

  const settled = () => new Promise((r) => setImmediate(r));
  const focus = async (focused: boolean, active = focused) => {
    state.fire({ focused, active });
    await settled();
  };
  const ran = async (value: string) => {
    ended.fire({ execution: { commandLine: { value } } } as unknown as vscode.TerminalShellExecutionEndEvent);
    await settled();
  };

  beforeEach(async () => {
    missing = true;
    looking = null;
    looks = 0;
    watch = watchForCodex({ looking: () => looking, missing: () => missing, look: () => void looks++ }, signs);
    // Wherever the test window's own focus is, it starts from here.
    await focus(false);
  });
  afterEach(() => watch.dispose());

  it("looks once when the user comes back to the window", async () => {
    await focus(true);
    assert.equal(looks, 1);
    // Idle, and at work again: the user was here all along.
    await focus(true, false);
    await focus(true);
    assert.equal(looks, 1);
    await focus(false);
    assert.equal(looks, 1);
    await focus(true);
    assert.equal(looks, 2);
  });

  it("looks when a command about Codex ends in a terminal, and after no other", async () => {
    await ran("pnpm test");
    assert.equal(looks, 0);
    await ran("npm install -g @openai/codex");
    await ran("codex login");
    await ran("winget install OpenAI.Codex");
    assert.equal(looks, 3);
  });

  it("leaves Codex alone once it can run", async () => {
    missing = false;
    await focus(true);
    await ran("codex login");
    assert.equal(looks, 0);
  });

  // The very first look has found nothing yet when the sign-in ends during it.
  for (const [signedIn, wanted] of [["too late for it", 1], ["in time for it", 0]] as const) {
    it(`waits for a look under way, for a sign-in that ends ${signedIn}`, async () => {
      missing = false;
      let done = () => {};
      looking = new Promise((r) => (done = r));
      await ran("codex login");
      assert.equal(looks, 0);
      missing = wanted === 1;
      done();
      await settled();
      assert.equal(looks, wanted);
    });
  }
});
