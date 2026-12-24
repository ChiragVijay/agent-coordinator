import { existsSync } from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Instructions } from "@agent-coordinator/core/node";
import { CodexAdapter } from "../src/index";
import { fakeCodex, recorder, tempDir } from "./helpers";

afterEach(() => {
  delete process.env.FAKE_CODEX_INSTRUCTIONS;
  delete process.env.FAKE_CODEX_SANDBOX;
});

/** Starts a session on the fake, and returns a way to ask it what it was told. */
async function start(opts: { instructions?: Instructions | null; resume?: string; readOnly?: boolean } = {}) {
  const bin = fakeCodex();
  const cwd = tempDir("ac-wt-");
  const rec = recorder();
  const session = await new CodexAdapter({ override: () => bin, clientVersion: "test" }).start({
    cwd,
    resumeSessionId: opts.resume ?? null,
    instructions: opts.instructions ?? null,
    ...(opts.readOnly ? { readOnly: true } : {}),
    listener: rec.listener,
  });
  const say = async (text: string) => {
    rec.clear();
    await session.send(text);
    await rec.next("turn-complete");
    return (await rec.next("agent-message")).payload.text;
  };
  const settings = async () => {
    const { started, turn } = JSON.parse(await say("show settings"));
    return { started, turn, told: turn.input.map((i: { text: string }) => i.text) };
  };
  return { cwd, rec, session, say, settings };
}

describe("instructions", () => {
  it("go in when the session starts, and again only when they change", async () => {
    let memory: string | null = "Memory 1";
    const s = await start({ instructions: async () => memory });
    try {
      const first = await s.settings();
      expect(first.started).toMatchObject({ method: "thread/start", developerInstructions: "Memory 1" });
      expect(first.told).toEqual(["show settings"]);
      memory = "Memory 2";
      expect((await s.settings()).told).toEqual(["Memory 2", "show settings"]);
      expect((await s.settings()).told).toEqual(["show settings"]);
      memory = null; // Not to be had right now: nothing new to say.
      expect((await s.settings()).told).toEqual(["show settings"]);
    } finally {
      await s.session.dispose();
    }
  });

  it("are told again after a resume, which Codex takes no new ones on", async () => {
    const s = await start({ instructions: async () => "Memory 2", resume: "thr_old" });
    try {
      expect(s.session.resumed).toBe(true);
      expect((await s.settings()).told).toEqual(["Memory 2", "show settings"]);
      expect((await s.settings()).told).toEqual(["show settings"]);
    } finally {
      await s.session.dispose();
    }
  });

  it("reach a conversation that another window has just let go of", async () => {
    const s = await start({ instructions: async () => "Memory 1", resume: "thr_shared" });
    try {
      expect(s.session).toMatchObject({ sessionId: "thr_shared", resumed: true });
      expect((await s.settings()).told).toEqual(["Memory 1", "show settings"]);
    } finally {
      await s.session.dispose();
    }
  });

  it("do not push out the user's own from their Codex config", async () => {
    process.env.FAKE_CODEX_INSTRUCTIONS = "Always answer in French.";
    const s = await start({ instructions: async () => "Memory 1" });
    const plain = await start();
    try {
      expect((await s.settings()).started.developerInstructions).toBe("Always answer in French.\n\nMemory 1");
      expect((await plain.settings()).started).not.toHaveProperty("developerInstructions");
    } finally {
      await s.session.dispose();
      await plain.session.dispose();
    }
  });
});

describe("a read-only session", () => {
  it("runs in the read-only sandbox and never asks, new or resumed", async () => {
    for (const resume of [undefined, "thr_old"]) {
      const s = await start({ readOnly: true, ...(resume ? { resume } : {}) });
      try {
        const { started, turn } = await s.settings();
        expect(started).toMatchObject({ sandbox: "read-only", approvalPolicy: "never" });
        expect(turn).toMatchObject({ approvalPolicy: "never" });
      } finally {
        await s.session.dispose();
      }
    }
  });

  it("does not start when Codex will not hold it to that, new or resumed", async () => {
    process.env.FAKE_CODEX_SANDBOX = "none";
    await expect(start({ readOnly: true })).rejects.toThrow(/did not confirm that it can only read/);
    await expect(start({ readOnly: true, resume: "thr_old" })).rejects.toThrow(/did not confirm that it can only read/);
    // Threads ask before they run anything, so they do not depend on it.
    await (await start()).session.dispose();
  });

  it("turns down edits and commands an agent asks for all the same", async () => {
    const s = await start({ readOnly: true });
    try {
      expect(await s.say("write made.txt")).toBe("The edit was declined.");
      expect(existsSync(path.join(s.cwd, "made.txt"))).toBe(false);
      expect(await s.say("run it")).toBe("You declined the command.");
      expect(s.rec.events.some((e) => e.type === "approval-request")).toBe(false);
    } finally {
      await s.session.dispose();
    }
  });
});
