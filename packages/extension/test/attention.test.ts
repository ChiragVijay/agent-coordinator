import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import type { HostMessage, Thread, ThreadEvent } from "@agent-coordinator/core";
import { Attention } from "../src/attention";

const settled = () => new Promise((r) => setTimeout(r, 1000));
const event = (type: ThreadEvent["type"], payload: unknown = {}) =>
  ({ v: 1, ts: new Date().toISOString(), threadId: "t", type, payload }) as ThreadEvent;
const done = (status: string) => event("turn-complete", { turnId: "u", status, error: null });

describe("Telling the user a thread needs them", () => {
  const window = vscode.window as unknown as Record<string, unknown>;
  const real = { info: window.showInformationMessage, warn: window.showWarningMessage };
  let shown: string[];
  let opened: HostMessage[];
  let looking: boolean;
  let thread: Pick<Thread, "name" | "status" | "askedBy">;
  let attention: Attention;

  // The extension itself runs in this window: let what the tests before this one did settle.
  before(settled);

  beforeEach(() => {
    shown = [];
    opened = [];
    looking = false;
    thread = { name: "Add a parser", status: "idle", askedBy: "user" };
    window.showInformationMessage = window.showWarningMessage = (text: string, button: string) => {
      shown.push(text);
      return Promise.resolve(button);
    };
    attention = new Attention(
      () => thread as Thread,
      () => looking,
      (page) => opened.push(page),
    );
  });
  afterEach(() => {
    attention.dispose();
    window.showInformationMessage = real.info;
    window.showWarningMessage = real.warn;
  });

  it("says once that it waits, however much it asks at once, and opens it", async () => {
    thread.status = "awaiting-approval";
    attention.events("t", [event("approval-request")]);
    attention.events("t", [event("approval-request")]);
    await settled();
    // One is answered and another comes: the user knows already.
    attention.events("t", [event("approval-decision")]);
    attention.events("t", [event("approval-request")]);
    await settled();
    assert.deepEqual(shown, ["Add a parser is waiting for your approval."]);
    assert.deepEqual(opened, [{ type: "openThread", id: "t" }]);

    thread.status = "running";
    attention.events("t", [event("approval-decision")]);
    thread.status = "awaiting-approval";
    attention.events("t", [event("approval-request")]);
    await settled();
    assert.equal(shown.length, 2);
  });

  it("says that a turn is done or failed, not that the user stopped it", async () => {
    for (const status of ["completed", "failed", "interrupted"]) {
      attention.events("t", [done(status)]);
      await settled();
    }
    // Stopped just after it asked something.
    attention.events("t", [event("approval-request")]);
    attention.events("t", [done("interrupted")]);
    await settled();
    assert.deepEqual(shown, ["Add a parser is done.", "Add a parser stopped with an error."]);
  });

  it("leaves work the coordinator gave out to the coordinator, unless it needs the user", async () => {
    thread.askedBy = "coordinator";
    attention.events("t", [done("completed")]);
    await settled();
    assert.deepEqual(shown, []);
    thread.status = "awaiting-approval";
    attention.events("t", [event("approval-request")]);
    await settled();
    assert.deepEqual(shown, ["Add a parser is waiting for your approval."]);
  });

  it("says once that the coordinator answered, and opens the chat", async () => {
    attention.answered(false, false);
    await settled();
    looking = true;
    attention.answered(false, false);
    await settled();
    looking = false;
    attention.answered(false, true);
    await settled();
    assert.deepEqual(shown, ["The coordinator has answered.", "The coordinator has news for you."]);
    opened.pop();
    assert.deepEqual(opened, [{ type: "navigate", view: "chat" }]);
  });

  it("stays quiet about what the user is looking at, and about a turn that goes straight on", async () => {
    looking = true;
    attention.events("t", [done("completed")]);
    await settled();
    looking = false;
    attention.events("t", [done("completed")]);
    thread.status = "running";
    await settled();
    assert.deepEqual(shown, []);
  });

  it("tells that a merge failed, and opens the thread", async () => {
    attention.mergeFailed("t");
    await settled();
    assert.deepEqual(shown, ["Add a parser could not be merged."]);
    assert.deepEqual(opened, [{ type: "openThread", id: "t", review: true }]);
  });

  it("does not let a thread's name become a link that runs a command", async () => {
    thread.name = "[Open](command:workbench.action.quit)";
    attention.events("t", [done("completed")]);
    await settled();
    assert.deepEqual(shown, ["[Open] (command:workbench.action.quit) is done."]);
  });

  it("tells once that the plan ran out, however many tasks stop on it", async () => {
    Object.assign(thread, { limited: { at: "", until: null, why: "plan" } });
    for (const id of ["a", "b", "c"]) {
      attention.events(id, [done("failed")]);
      attention.planRanOut(new Date(2099, 0, 2, 15, 10).toISOString());
    }
    await settled();
    assert.equal(shown.length, 1);
    assert.match(shown[0]!, /^Your Codex plan has run out\. Work goes on by itself after it resets, at .*Jan 2/);
    assert.deepEqual(opened, [{ type: "navigate", view: "threads" }]);
    // One that stops on it later, or is refused again right after the reset, is no news.
    attention.planRanOut(new Date(2099, 0, 2, 15, 12).toISOString());
    await settled();
    assert.equal(shown.length, 1);
    attention.planRanOut(new Date(2099, 0, 5, 9, 0).toISOString());
    await settled();
    assert.equal(shown.length, 2);
  });
});
