import * as assert from "node:assert/strict";
import type { HostMessage, ThreadEvent } from "@agent-coordinator/core";
import { LiveStream } from "../src/liveStream";

const beat = () => new Promise((r) => setTimeout(r, 120));
const finished = (itemId: string): ThreadEvent => ({
  v: 1,
  ts: new Date().toISOString(),
  threadId: "t",
  type: "agent-message",
  payload: { itemId, text: "Hello there" },
});

describe("Streaming to the sidebar", () => {
  let posted: HostMessage[];
  let live: LiveStream;
  beforeEach(() => {
    posted = [];
    live = new LiveStream((m) => posted.push(m));
  });
  afterEach(() => live.dispose());

  it("sends text in beats, and only the activity that lasted", async () => {
    for (const part of ["Hel", "lo ", "the"]) live.delta("t", "m1", part);
    live.activity("t", null);
    live.activity("t", "Running pnpm test");
    await beat();
    live.delta("t", "m1", "re");
    await beat();
    assert.deepEqual(posted, [
      { type: "delta", threadId: "t", itemId: "m1", text: "Hello the" },
      { type: "activity", threadId: "t", text: "Running pnpm test" },
      { type: "delta", threadId: "t", itemId: "m1", text: "re" },
    ]);
  });

  it("says at once what a new thread is doing, once", async () => {
    live.activityNow("t", "Starting Codex");
    assert.deepEqual(posted, [{ type: "activity", threadId: "t", text: "Starting Codex" }]);
    await beat();
    assert.equal(posted.length, 1);
  });

  it("gives a sidebar that opens half-way the text from its start, once", async () => {
    live.delta("t", "m1", "Hello ");
    live.activity("t", "Writing");
    await beat();
    posted.length = 0;
    live.rewind();
    // More comes in before the page has asked for anything.
    live.delta("t", "m1", "there");
    await beat();
    assert.deepEqual(posted, [
      { type: "delta", threadId: "t", itemId: "m1", text: "Hello there" },
      { type: "activity", threadId: "t", text: "Writing" },
    ]);
  });

  it("does not repeat text whose finished message is in the log", async () => {
    live.delta("t", "m1", "Hello there");
    live.stored("t", [finished("m1")]);
    live.rewind();
    await beat();
    assert.deepEqual(posted, []);
  });
});
