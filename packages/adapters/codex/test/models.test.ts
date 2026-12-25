import { expect, it } from "vitest";
import { type ModelChoice, NO_CHOICE } from "@agent-coordinator/core";
import { CodexAdapter } from "../src/index";
import { fakeCodex, recorder, tempDir } from "./helpers";

/** A session whose model can be changed, and what each turn told Codex about it. */
async function start(choice: ModelChoice, resume: string | null = null) {
  const bin = fakeCodex();
  const rec = recorder();
  const picked = { choice };
  const session = await new CodexAdapter({ override: () => bin, clientVersion: "test" }).start({
    cwd: tempDir("ac-wt-"),
    resumeSessionId: resume,
    instructions: null,
    model: () => picked.choice,
    listener: rec.listener,
  });
  const turn = async () => {
    rec.clear();
    await session.send("show settings");
    await rec.next("turn-complete");
    const told = JSON.parse((await rec.next("agent-message")).payload.text);
    return [told.started.model, told.turn.model, told.turn.effort];
  };
  return { picked, session, turn };
}

it("says nothing about the model until one is picked, and names the default to go back to it", async () => {
  const s = await start(NO_CHOICE);
  try {
    expect(await s.turn()).toEqual([undefined, undefined, undefined]);
    s.picked.choice = { model: "fake-small", effort: "low" };
    expect(await s.turn()).toEqual([undefined, "fake-small", "low"]);
    s.picked.choice = NO_CHOICE;
    expect(await s.turn()).toEqual([undefined, "fake-large", "medium"]);
  } finally {
    await s.session.dispose();
  }
});

it("starts with the picked model, with reasoning it offers", async () => {
  const s = await start({ model: "fake-small", effort: "high" });
  try {
    expect(await s.turn()).toEqual(["fake-small", "fake-small", "medium"]);
  } finally {
    await s.session.dispose();
  }
});

it("goes back to the default in a resumed conversation too, which may have used another model", async () => {
  const s = await start(NO_CHOICE, "thr_old");
  try {
    expect(await s.turn()).toEqual([undefined, "fake-large", "medium"]);
  } finally {
    await s.session.dispose();
  }
});
