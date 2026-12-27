import { describe, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import * as path from "node:path";
import { type AgentEvent, NO_SETUP, type Queued, type Setup } from "../src/index";
import { type AgentAdapter, AgentRunner, openWorkspace, type SessionListener } from "../src/node/index";
import { git, tempDir, tempRepo } from "./helpers";

const queued = (text: string): Queued => ({ text, by: "user", after: null });

/** A window on a project that starts up to `limit` waiting tasks by itself, with an agent that does only what the test has it report. */
async function windowOn(root: string, repo: string, limit = 5, setup: Setup = NO_SETUP) {
  const threads = (await openWorkspace({ root, mode: "extension", name: "demo", repoRoot: repo, setup: async () => setup })).threads!;
  const agents: SessionListener[] = [];
  const activity: (string | null)[] = [];
  const sent: string[] = [];
  const setups: string[] = [];
  const adapter = {
    start: async (o: { listener: SessionListener }) => {
      agents.push(o.listener);
      return { sessionId: `s-${agents.length}`, resumed: false, send: async (text: string) => void sent.push(text), interrupt: async () => undefined, respond: () => true, dispose: async () => undefined };
    },
  } as unknown as AgentAdapter;
  const runner: AgentRunner = new AgentRunner(threads, () => adapter, {
    changed: () => undefined,
    delta: () => undefined,
    activity: (_id, text) => void activity.push(text),
    setupStarts: (id) => (setups.push(id), () => undefined),
    freed: () => void (limit && runner.startQueued(limit)),
    failed: (_id, err) => {
      throw err;
    },
  });
  return { threads, runner, agents, activity, sent, setups };
}

const started = (turnId: string) => ({ type: "turn-started", payload: { turnId } }) as AgentEvent;
const ended = (turnId: string) => ({ type: "turn-complete", payload: { turnId, status: "completed", error: null } }) as AgentEvent;
const settled = () => new Promise((r) => setTimeout(r, 150));

describe("tasks in the user's folder", () => {
  it("keeps one that goes on by itself while its leases are being let go", async () => {
    const { threads, runner, agents } = await windowOn(tempDir("ac-store-"), tempRepo());
    const a = await threads.create({ name: "A", agent: "codex", place: "folder" });
    await runner.send(a.id, "go");
    agents[0]!.event(started("1"));
    await settled();
    const b = await threads.create({ name: "B", agent: "codex", place: "folder", queued: queued("next") });

    const release = threads.leases.release.bind(threads.leases);
    let once = true;
    threads.leases.release = async (id) => {
      await release(id);
      if (id !== a.id || !once) return;
      once = false;
      agents[0]!.event(started("2"));
    };
    agents[0]!.event(ended("1"));
    await settled();
    expect(threads.get(a.id).status).toBe("running");
    expect(threads.get(b.id).queued?.text).toBe("next");
    expect(agents).toHaveLength(1);

    // The one that waited goes as soon as that turn is over too.
    agents[0]!.event(ended("2"));
    await vi.waitFor(() => expect(threads.get(b.id).queued).toBeNull(), 5000);
    await runner.dispose();
  });

  it("says when one has to wait for another window, and does not leave it shown as starting", async () => {
    const repo = tempRepo();
    const root = tempDir("ac-store-");
    const one = await windowOn(root, repo, 0);
    const a = await one.threads.create({ name: "A", agent: "codex", place: "folder" });
    const b = await one.threads.create({ name: "B", agent: "codex", place: "folder", queued: queued("next") });
    const two = await windowOn(root, repo, 0);
    await one.runner.send(a.id, "go");

    expect(await two.runner.start(b.id)).toBe(false);
    expect(two.activity.at(-1)).toBeNull();
    expect(two.threads.get(b.id).queued?.text).toBe("next");

    await one.runner.stop(a.id);
    expect(await two.runner.start(b.id)).toBe(true);
    expect(two.threads.get(b.id).queued).toBeNull();
    await Promise.all([one.runner.dispose(), two.runner.dispose()]);
  });
});

describe("setting up before the agent starts", () => {
  /** The command waits until the test lets it go on, with the exit code to end with. */
  function slowSetup() {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "setup.js"), "const fs = require('fs'); setInterval(() => { try { process.exit(Number(fs.readFileSync(process.argv[2], 'utf8') || 'x')) } catch {} }, 20)");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "setup");
    const gate = path.join(tempDir(), "gate");
    return { repo, root: tempDir("ac-store-"), setup: { command: `node setup.js "${gate}"`, files: [] }, go: (code: number) => writeFileSync(gate, String(code)) };
  }

  it("holds the message until the copy is ready, with what was added to it meanwhile", async () => {
    const { repo, root, setup, go } = slowSetup();
    const w = await windowOn(root, repo, 5, setup);
    const t = await w.threads.create({ name: "A", agent: "codex", queued: queued("build it") });
    const start = w.runner.start(t.id);
    await expect.poll(() => w.activity.at(-1)).toBe("Setting up");
    expect(w.runner.hasSessions()).toBe(true);
    expect(() => w.runner.assertIdle(t.id, "archiving it")).toThrow(/working/);
    // Another window on the project sees that it is taken.
    const other = await windowOn(root, repo, 0, setup);
    expect(await other.threads.runningElsewhere(t.id)).toBe(true);
    await expect(other.threads.archive(t.id)).rejects.toThrow(/another VS Code window/);
    await w.threads.queue(t.id, { text: "and test it", by: "coordinator", after: null });
    expect(w.sent).toEqual([]);
    go(0);
    await start;
    expect(w.sent).toEqual(["build it\n\nand test it"]);
    expect(w.threads.get(t.id)).toMatchObject({ setup: null, queued: null });
    await Promise.all([w.runner.dispose(), other.runner.dispose()]);
  });

  it("waits for the user when it fails, and then tries again or starts anyway", async () => {
    const { repo, root, setup, go } = slowSetup();
    go(1);
    const w = await windowOn(root, repo, 5, setup);
    const a = await w.threads.create({ name: "A", agent: "codex" });
    await w.runner.send(a.id, "first");
    expect(w.threads.get(a.id)).toMatchObject({ setup: "failed", queued: { text: "first" }, status: "idle" });
    expect(w.activity.at(-1)).toBeNull();
    // Nothing starts it but the user, and no message slips past.
    w.runner.startQueued(5);
    await settled();
    expect(w.sent).toEqual([]);
    await expect(w.runner.send(a.id, "second")).rejects.toThrow(/not set up yet/);
    const before = w.activity.length;
    await w.runner.start(a.id, true);
    expect(w.sent).toEqual(["first"]);
    // Starting anyway sets nothing up, so it neither says so nor clears what the failed setup printed.
    expect(w.activity.slice(before)).not.toContain("Setting up");
    expect(w.setups).toEqual([a.id]);

    const b = await w.threads.create({ name: "B", agent: "codex", queued: queued("other") });
    await w.runner.start(b.id);
    go(0);
    await w.runner.start(b.id);
    expect(w.sent).toEqual(["first", "other"]);
    await w.runner.dispose();
  });

  it("can be stopped, and starts over by itself after the window closed", async () => {
    const { repo, root, setup, go } = slowSetup();
    const w = await windowOn(root, repo, 5, setup);
    const a = await w.threads.create({ name: "A", agent: "codex" });
    const sending = w.runner.send(a.id, "hello");
    await expect.poll(() => w.activity.at(-1)).toBe("Setting up");
    await w.runner.interrupt(a.id);
    await sending;
    expect(w.threads.get(a.id)).toMatchObject({ setup: "failed", note: "Setup was stopped." });

    const again = w.runner.start(a.id);
    // While it runs again, it does not ask for the user any more.
    await expect.poll(() => w.threads.get(a.id)).toMatchObject({ setup: "due", note: null });
    const b = await w.threads.create({ name: "B", agent: "codex", queued: queued("go") });
    const starting = w.runner.start(b.id);
    await expect.poll(() => w.activity.filter((x) => x === "Setting up").length).toBe(3);
    await w.runner.dispose("closed");
    await Promise.all([again, starting]);
    expect(w.threads.get(a.id)).toMatchObject({ setup: "due", queued: { text: "hello" } });
    expect(w.threads.get(b.id)).toMatchObject({ setup: "due", queued: { text: "go" } });

    go(0);
    const next = await windowOn(root, repo, 5, setup);
    next.runner.startQueued(5);
    await expect.poll(() => next.sent.toSorted()).toEqual(["go", "hello"]);
    await next.runner.dispose();
  });
});
