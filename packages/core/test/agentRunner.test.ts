import { afterEach, describe, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import * as path from "node:path";
import { type AgentEvent, applyEvent, NO_SETUP, type Queued, type Setup, TAKEN_BACK, type Thread, waitsFor } from "../src/index";
import { type AgentAdapter, AgentRunner, GO_ON, openWorkspace, type SessionListener } from "../src/node/index";
import { git, tempDir, tempRepo } from "./helpers";

const queued = (text: string): Queued => ({ text, by: "user", after: null });

/** A window on a project that starts up to `limit` waiting tasks by itself, with an agent that does only what the test has it report. */
async function windowOn(root: string, repo: string, limit = 5, setup: Setup = NO_SETUP) {
  const threads = (await openWorkspace({ root, mode: "extension", name: "demo", repoRoot: repo, setup: async () => setup })).threads!;
  const agents: SessionListener[] = [];
  const activity: (string | null)[] = [];
  const sent: string[] = [];
  const setups: string[] = [];
  const finished: [string, string][] = [];
  const settings = { autoResume: true, limit };
  /** What went wrong outside a turn, for a test that expects it. */
  const failed = { expected: false, errors: [] as Error[] };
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
    freed: () => void (settings.limit && runner.startQueued(settings.limit)),
    finished: (id, status) => void finished.push([id, status]),
    autoResume: () => settings.autoResume,
    failed: (_id, err) => {
      if (!failed.expected) throw err;
      failed.errors.push(err as Error);
    },
  });
  return { threads, runner, agents, activity, sent, setups, finished, settings, failed, adapter };
}

const started = (turnId: string) => ({ type: "turn-started", payload: { turnId } }) as AgentEvent;
const ended = (turnId: string) => ({ type: "turn-complete", payload: { turnId, status: "completed", error: null } }) as AgentEvent;
const settled = () => new Promise((r) => setTimeout(r, 150));

describe("a task that builds on another", () => {
  it("is not started by itself once that one was discarded, only when the user says so", async () => {
    const { threads, runner, sent } = await windowOn(tempDir("ac-store-"), tempRepo());
    const fix = await threads.create({ name: "Fix", agent: "codex" });
    const docs = await threads.create({ name: "Docs", agent: "codex", queued: { ...queued("document it"), after: fix.id } });
    await threads.create({ name: "Other", agent: "codex", place: "read-only", queued: queued("look") });
    await threads.discard(fix.id);
    runner.startQueued(5);
    await expect.poll(() => sent).toEqual(["look"]);
    await settled();
    expect(sent).toEqual(["look"]);
    expect(await runner.start(docs.id)).toBe(true);
    expect(sent).toEqual(["look", "document it"]);
    await runner.dispose();
  });
});

describe("tasks in the user's folder", () => {
  it("keeps one that goes on by itself while its leases are being let go", async () => {
    const { threads, runner, agents } = await windowOn(tempDir("ac-store-"), tempRepo());
    const a = await threads.create({ name: "A", agent: "codex", place: "folder" });
    await runner.send(a.id, "go");
    agents[0]!.event(started("1"));
    await expect.poll(() => threads.get(a.id).status).toBe("running");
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
    // The first turn is stored as over before its leases are let go, and the second one after that.
    await expect.poll(() => !once && threads.get(a.id).status).toBe("running");
    await settled();
    expect(threads.get(b.id).queued?.text).toBe("next");
    expect(agents).toHaveLength(1);

    // The one that waited goes as soon as that turn is over too.
    agents[0]!.event(ended("2"));
    await expect.poll(() => threads.get(b.id).queued).toBeNull();
    await runner.dispose();
  });

  it("keeps the lease of one that goes on by itself while the folder is being let go", async () => {
    const { threads, runner, agents } = await windowOn(tempDir("ac-store-"), tempRepo());
    const a = await threads.create({ name: "A", agent: "codex", place: "folder" });
    await runner.send(a.id, "go");
    agents[0]!.event(started("1"));
    agents[0]!.event(ended("1"));
    await expect.poll(() => runner.isBusy(a.id)).toBe(false);

    const release = threads.leases.release.bind(threads.leases);
    let once = true;
    threads.leases.release = async (id) => {
      if (once) {
        once = false;
        agents[0]!.event(started("2"));
        // By then that turn has looked at the task's lease, and waits for the folder.
        await settled();
      }
      await release(id);
    };
    // No limit stopped it, so there is nothing to go on with, and it lets go of what it took to look.
    await runner.resume(a.id);
    expect(once).toBe(false);
    await expect.poll(() => threads.get(a.id).status).toBe("running");
    expect(threads.leases.holds(a.id)).toBe(true);
    expect(runner.isBusy(a.id)).toBe(true);

    agents[0]!.event(ended("2"));
    await expect.poll(() => runner.isBusy(a.id)).toBe(false);
    expect(threads.leases.holds(a.id)).toBe(false);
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

describe("a click on Start while the queue looks at the same task", () => {
  /** Calls `click` once, as the task is let go of: the last moment at which it still counts as busy. */
  function atTheEnd(w: Awaited<ReturnType<typeof windowOn>>, threadId: string, click: () => void) {
    const release = w.threads.leases.release.bind(w.threads.leases);
    let once = true;
    w.threads.leases.release = async (id) => {
      if (id === threadId && once) {
        once = false;
        // A click comes from outside, never from within the call that lets go.
        await Promise.resolve();
        click();
      }
      return release(id);
    };
  }

  it("says that it has to wait for another window, however late the click comes", async () => {
    const repo = tempRepo();
    const root = tempDir("ac-store-");
    const one = await windowOn(root, repo, 0);
    const a = await one.threads.create({ name: "A", agent: "codex", place: "folder" });
    const b = await one.threads.create({ name: "B", agent: "codex", place: "folder", queued: queued("next") });
    const two = await windowOn(root, repo, 0);
    await one.runner.send(a.id, "go");

    two.runner.startQueued(5);
    expect(two.runner.isBusy(b.id)).toBe(true);
    expect(await two.runner.start(b.id)).toBe(false);

    let late: Promise<boolean> | undefined;
    atTheEnd(two, b.id, () => {
      two.activity.push("Starting");
      late = two.runner.start(b.id);
    });
    two.runner.startQueued(5);
    await expect.poll(() => late !== undefined).toBe(true);
    expect(await late).toBe(false);
    expect(two.activity.at(-1)).toBeNull();
    expect(two.runner.isBusy(b.id)).toBe(false);
    expect(two.threads.get(b.id).queued?.text).toBe("next");
    expect(two.sent).toEqual([]);
    await Promise.all([one.runner.dispose(), two.runner.dispose()]);
  });

  it("starts it once when it can go", async () => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo());
    const t = await w.threads.create({ name: "A", agent: "codex", place: "folder", queued: queued("go") });
    w.runner.startQueued(5);
    expect(await Promise.all([w.runner.start(t.id), w.runner.start(t.id)])).toEqual([true, true]);
    expect(w.sent).toEqual(["go"]);
    expect(w.agents).toHaveLength(1);
    // Its turn is under way now, which is not something to wait for.
    expect(await w.runner.start(t.id)).toBe(true);
    await w.runner.dispose();
  });

  it("takes the user's answer about the setup, once", async () => {
    const { repo, root, setup, go } = slowSetup();
    go(1);
    const one = await windowOn(root, repo, 0, setup);
    const t = await one.threads.create({ name: "A", agent: "codex", queued: queued("go") });
    const two = await windowOn(root, repo, 0, setup);
    await one.runner.start(t.id);
    // This window learns only now that the setup failed, and shows that before its look is over.
    let clicks: Promise<unknown> | undefined;
    atTheEnd(two, t.id, () => (clicks = Promise.all([two.runner.start(t.id, "confirmed"), two.runner.start(t.id, "confirmed")])));
    two.runner.startQueued(5);
    await expect.poll(() => clicks !== undefined).toBe(true);
    await clicks;
    expect(two.setups).toEqual([t.id]);
    expect(two.threads.get(t.id)).toMatchObject({ setup: "failed", queued: { text: "go" } });
    // Another answer to what came of it counts, just as early.
    let skip: Promise<boolean> | undefined;
    atTheEnd(two, t.id, () => (skip = two.runner.start(t.id, "skip")));
    await two.runner.start(t.id, "confirmed");
    expect(await skip).toBe(true);
    expect(two.setups).toEqual([t.id, t.id]);
    expect(two.sent).toEqual(["go"]);
    await Promise.all([one.runner.dispose(), two.runner.dispose()]);
  });

  it("takes the user's answer while a message that cannot go yet is refused", async () => {
    const { repo, root, setup, go } = slowSetup();
    go(1);
    const w = await windowOn(root, repo, 0, setup);
    const t = await w.threads.create({ name: "A", agent: "codex", queued: queued("go") });
    await w.runner.start(t.id);
    const refused = w.runner.send(t.id, "resolve", "later").then(() => null, (err: Error) => err.message);
    expect(await w.runner.start(t.id, "skip")).toBe(true);
    expect(await refused).toEqual(expect.stringMatching(/not set up yet/));
    expect(w.sent).toEqual(["go"]);
    await w.runner.dispose();
  });

  it.each(["confirmed", "skip"] as const)("does not go against a Stop meanwhile (%s)", async (answer) => {
    const { repo, root, setup } = slowSetup();
    const w = await windowOn(root, repo, 5, setup);
    const t = await w.threads.create({ name: "A", agent: "codex", queued: queued("go") });
    w.runner.startQueued(5);
    await expect.poll(() => w.activity.at(-1)).toBe("Setting up");
    const click = w.runner.start(t.id, answer);
    await w.runner.interrupt(t.id);
    expect(await click).toBe(true);
    expect(w.setups).toEqual([t.id]);
    expect(w.sent).toEqual([]);
    expect(w.threads.get(t.id)).toMatchObject({ setup: "failed", queued: { text: "go" } });
    await w.runner.dispose();
  });

  it("starts what waits when the last turn is just being let go of", async () => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo(), 0);
    const t = await w.threads.create({ name: "A", agent: "codex", place: "read-only" });
    await w.runner.send(t.id, "first");
    w.agents[0]!.event(started("1"));
    await expect.poll(() => w.threads.get(t.id).status).toBe("running");
    await w.threads.queue(t.id, queued("next"));
    let click: Promise<boolean> | undefined;
    atTheEnd(w, t.id, () => (click = w.runner.start(t.id)));
    w.agents[0]!.event(ended("1"));
    await expect.poll(() => click !== undefined).toBe(true);
    expect(await click).toBe(true);
    expect(w.sent).toEqual(["first", "next"]);
    await w.runner.dispose();
  });

  it("starts nothing when the project closes meanwhile", async () => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo(), 0);
    const t = await w.threads.create({ name: "A", agent: "codex", queued: queued("go") });
    const { go } = holdCopy(w.threads);
    w.runner.startQueued(5);
    const click = w.runner.start(t.id);
    await w.runner.dispose();
    go();
    expect(await click).toBe(true);
    expect(w.agents).toHaveLength(0);
    expect(w.threads.get(t.id).queued?.text).toBe("go");
  });
});

describe("taking back a message that waits", () => {
  const waiting = (text: string, by: "user" | "coordinator" = "coordinator"): Queued => ({ text, by, after: null });

  it("keeps a new task that never started, and sends only what the user writes next", async () => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo());
    const t = await w.threads.create({ name: "A", agent: "codex", queued: waiting("build it") });
    expect(await w.runner.takeBack(t.id)).toMatchObject({ text: "build it", events: [{ type: "queued" }] });
    expect(w.threads.get(t.id)).toMatchObject({ queued: null, takenBack: true, worktreePath: null, status: "idle" });
    expect(await w.runner.takeBack(t.id)).toEqual({ text: null, events: [] });
    w.runner.startQueued(5);
    await settled();
    expect(w.sent).toEqual([]);
    // It is free again, and the window closing and opening changes nothing.
    expect(w.runner.isBusy(t.id)).toBe(false);
    expect((await w.threads.load())[0]).toMatchObject({ queued: null, takenBack: true });

    await w.runner.send(t.id, "build something else");
    expect(w.sent).toEqual(["build something else"]);
    expect(w.threads.get(t.id).takenBack).toBeUndefined();
    await w.runner.dispose();
  });

  it("takes back what waits for the end of a turn, and leaves the turn alone", async () => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo());
    const t = await w.threads.create({ name: "A", agent: "codex", place: "read-only" });
    await w.runner.send(t.id, "first");
    // On its way, but not in the log as a turn yet.
    expect(await w.runner.takeBack(t.id)).toEqual({ text: null, events: [] });
    w.agents[0]!.event(started("1"));
    await expect.poll(() => w.threads.get(t.id).status).toBe("running");
    await w.threads.queue(t.id, waiting("then this"));
    expect((await w.runner.takeBack(t.id)).text).toBe("then this");
    expect(w.threads.get(t.id)).toMatchObject({ status: "running", queued: null });
    expect(w.threads.leases.holds(t.id)).toBe(true);
    w.agents[0]!.event(ended("1"));
    await expect.poll(() => w.finished).toEqual([[t.id, "completed"]]);
    await settled();
    expect(w.sent).toEqual(["first"]);
    await w.runner.dispose();
  });

  it("is sent or taken back, never both, whichever window is first", async () => {
    const repo = tempRepo();
    const root = tempDir("ac-store-");
    const one = await windowOn(root, repo, 0);
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) ids.push((await one.threads.create({ name: `T${i}`, agent: "codex", place: "read-only", queued: waiting(`go ${i}`) })).id);
    const two = await windowOn(root, repo, 0);
    const taken = await Promise.all(
      ids.map(async (id, i) => {
        const start = () => two.runner.start(id);
        const take = () => one.runner.takeBack(id).then((r) => r.text, () => null);
        const [, text] = i % 2 ? await Promise.all([start(), take()]) : await Promise.all([take(), start()]).then(([a, b]) => [b, a] as const);
        return text;
      }),
    );
    ids.forEach((_, i) => expect(two.sent.includes(`go ${i}`), `go ${i}`).toBe(taken[i] === null));
    await Promise.all([one.runner.dispose(), two.runner.dispose()]);
  });

  it("does not come back with what the coordinator adds in another window at that moment", async () => {
    const repo = tempRepo();
    const root = tempDir("ac-store-");
    const one = await windowOn(root, repo, 0);
    const t = await one.threads.create({ name: "A", agent: "codex", place: "read-only", queued: waiting("first") });
    const two = await windowOn(root, repo, 0);
    // Between that window's look at what waits and its own line in the log.
    const { store } = two.threads as unknown as { store: { appendEvent(e: unknown): Promise<void> } };
    const append = store.appendEvent.bind(store);
    let taken: string | null = null;
    store.appendEvent = async (e) => {
      store.appendEvent = append;
      taken = (await one.runner.takeBack(t.id)).text;
      await append(e);
    };
    expect((await two.threads.queue(t.id, waiting("second"))).thread.queued?.text).toBe("second");
    expect(taken).toBe("first");
    await one.runner.start(t.id);
    expect(one.sent).toEqual(["second"]);
    await Promise.all([one.runner.dispose(), two.runner.dispose()]);
  });

  it("hands back all of it when something was added just before", async () => {
    const repo = tempRepo();
    const root = tempDir("ac-store-");
    const one = await windowOn(root, repo, 0);
    const t = await one.threads.create({ name: "A", agent: "codex", place: "read-only", queued: waiting("first") });
    const two = await windowOn(root, repo, 0);
    await two.threads.queue(t.id, waiting("second"));
    expect((await one.runner.takeBack(t.id)).text).toBe("first\n\nsecond");
    expect((await two.threads.load())[0]?.queued).toBeNull();
    await Promise.all([one.runner.dispose(), two.runner.dispose()]);
  });

  it("refuses while another window has the task", async () => {
    const repo = tempRepo();
    const root = tempDir("ac-store-");
    const one = await windowOn(root, repo, 0);
    const t = await one.threads.create({ name: "A", agent: "codex", place: "read-only" });
    const two = await windowOn(root, repo, 0);
    await one.runner.send(t.id, "first");
    await one.threads.queue(t.id, waiting("then this"));
    await expect(two.runner.takeBack(t.id)).rejects.toThrow(/another VS Code window/);
    expect(one.threads.get(t.id).queued?.text).toBe("then this");
    expect(two.runner.isBusy(t.id)).toBe(false);
    await Promise.all([one.runner.dispose(), two.runner.dispose()]);
  });

  it("sets up the copy again for the next message when the setup had failed", async () => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo(), 5, { command: "exit 1", files: [] });
    const t = await w.threads.create({ name: "A", agent: "codex", queued: waiting("build it", "user") });
    await w.runner.start(t.id);
    expect(w.threads.get(t.id)).toMatchObject({ setup: "failed", queued: { text: "build it" } });
    expect((await w.runner.takeBack(t.id)).text).toBe("build it");
    expect(w.threads.get(t.id)).toMatchObject({ setup: "due", queued: null, note: null });
    await w.runner.send(t.id, "build it well");
    expect(w.setups).toHaveLength(2);
    expect(w.threads.get(t.id)).toMatchObject({ setup: "failed", queued: { text: "build it well" } });
    await w.runner.dispose();
  });

  it("is written so that 0.2.0 does not send it either", () => {
    // That version keeps the event as it is, and starts nothing that waits for a task which itself waits.
    // One that it adds to waits for nothing here.
    const ev = (payload: Queued) => ({ v: 1, ts: "", threadId: "a", type: "queued", payload }) as const;
    const next = [TAKEN_BACK("a", "user"), { text: "next", by: "coordinator" as const, after: "a" }].map(ev).reduce<Thread | null>(applyEvent, { id: "a" } as Thread);
    expect(next?.queued).toEqual({ text: "next", by: "coordinator", after: null });
    const read = { id: "a", place: "read-only", status: "idle", merged: null, queued: TAKEN_BACK("a", "user") } as unknown as Thread;
    for (const place of ["read-only", "auto"] as const) expect(waitsFor({ ...read, place }, [{ ...read, place }])).not.toBeNull();
  });
});

/** The command waits until the test lets it go on, with the exit code to end with. */
function slowSetup() {
  const repo = tempRepo();
  writeFileSync(path.join(repo, "setup.js"), "const fs = require('fs'); setInterval(() => { try { process.exit(Number(fs.readFileSync(process.argv[2], 'utf8') || 'x')) } catch {} }, 20)");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "setup");
  const gate = path.join(tempDir(), "gate");
  return { repo, root: tempDir("ac-store-"), setup: { command: `node setup.js "${gate}"`, files: [] }, go: (code: number) => writeFileSync(gate, String(code)) };
}

describe("setting up before the agent starts", () => {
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
    await w.threads.queue(t.id, { text: "and test it", by: "coordinator" });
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
    await w.runner.start(a.id, "skip");
    expect(w.sent).toEqual(["first"]);
    // Starting anyway sets nothing up, so it neither says so nor clears what the failed setup printed.
    expect(w.activity.slice(before)).not.toContain("Setting up");
    expect(w.setups).toEqual([a.id]);

    const b = await w.threads.create({ name: "B", agent: "codex", queued: queued("other") });
    await w.runner.start(b.id);
    go(0);
    // Only the user's own answer runs it again.
    await w.runner.start(b.id);
    expect(w.threads.get(b.id).setup).toBe("failed");
    await w.runner.start(b.id, "confirmed");
    expect(w.sent).toEqual(["first", "other"]);
    await w.runner.dispose();
  });

  it("does not take another window's look at the queue for the user's answer", async () => {
    const { repo, root, setup, go } = slowSetup();
    go(1);
    const one = await windowOn(root, repo, 0, setup);
    const t = await one.threads.create({ name: "A", agent: "codex", queued: queued("go") });
    const two = await windowOn(root, repo, 0, setup);
    await one.runner.start(t.id);
    expect(one.threads.get(t.id).setup).toBe("failed");
    // This window has not read that yet.
    expect(two.threads.get(t.id).setup).toBeNull();
    go(0);
    two.runner.startQueued(5);
    await expect.poll(() => two.threads.get(t.id).setup).toBe("failed");
    await settled();
    expect(two.setups).toEqual([]);
    expect(two.sent).toEqual([]);
    await Promise.all([one.runner.dispose(), two.runner.dispose()]);
  });

  it("does not start the agent when it is stopped, or the window closes, just as the setup ends", async () => {
    const { repo, root, setup, go } = slowSetup();
    go(0);
    for (const end of ["interrupt", "dispose"] as const) {
      const w = await windowOn(root, repo, 5, setup);
      const t = await w.threads.create({ name: end, agent: "codex", queued: queued("go") });
      const record = w.threads.record.bind(w.threads);
      let ending: Promise<void> | undefined;
      w.threads.record = (id, events) => {
        if (events.some((e) => e.type === "setup" && e.payload.result === "done")) ending = end === "interrupt" ? w.runner.interrupt(id) : w.runner.dispose();
        return record(id, events);
      };
      await w.runner.start(t.id);
      await ending;
      await settled();
      expect(w.sent).toEqual([]);
      expect(w.threads.get(t.id)).toMatchObject({ setup: end === "interrupt" ? "failed" : null, queued: { text: "go" } });
      await w.runner.dispose();
    }
  });

  it("can leave the setup for a later message", async () => {
    const { repo, root, setup, go } = slowSetup();
    go(0);
    const w = await windowOn(root, repo, 5, setup);
    const t = await w.threads.create({ name: "A", agent: "codex" });
    await w.runner.send(t.id, "resolve", "later");
    expect(w.sent).toEqual(["resolve"]);
    expect(w.setups).toEqual([]);
    expect(w.threads.get(t.id).setup).toBe("due");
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

    const again = w.runner.start(a.id, "confirmed");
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

describe("a task started although the one it builds on was discarded", () => {
  it("goes on by itself, once, when the window closed while its copy was set up", async () => {
    const { repo, root, setup, go } = slowSetup();
    const w = await windowOn(root, repo, 5, setup);
    const fix = await w.threads.create({ name: "Fix", agent: "codex" });
    const docs = await w.threads.create({ name: "Docs", agent: "codex", queued: { ...queued("document it"), after: fix.id } });
    await w.threads.discard(fix.id);
    const starting = w.runner.start(docs.id);
    await expect.poll(() => w.activity.at(-1)).toBe("Setting up");
    await w.runner.dispose("closed");
    await starting;
    expect(w.sent).toEqual([]);

    go(0);
    const next = await windowOn(root, repo, 5, setup);
    expect(next.threads.get(docs.id)).toMatchObject({ setup: "due", queued: { after: fix.id } });
    next.runner.startQueued(5);
    await expect.poll(() => next.sent).toEqual(["document it"]);
    next.runner.startQueued(5);
    await settled();
    expect(next.sent).toHaveLength(1);
    await next.runner.dispose();
  });
});

/** Making a copy waits, once it is `reached`, until the test says `go`. With `error`, it fails then. */
function holdCopy(threads: Awaited<ReturnType<typeof windowOn>>["threads"], error?: string) {
  const prepare = threads.prepare.bind(threads);
  let go = () => {};
  const gate = new Promise<void>((r) => (go = r));
  let arrived = () => {};
  const reached = new Promise<void>((r) => (arrived = r));
  threads.prepare = async (id) => {
    arrived();
    await gate;
    threads.prepare = prepare;
    if (error) throw new Error(error);
    return prepare(id);
  };
  return { reached, go };
}

describe("what the coordinator adds while a task is being started", () => {
  const add = (text: string): Queued => ({ text, by: "coordinator", after: null });
  type Window = Awaited<ReturnType<typeof windowOn>>;
  /** The messages in the task's log, as its page shows them. */
  const messages = async (w: Window, id: string) =>
    (await w.threads.events(id)).records.flatMap((e) => (e.type === "user-message" ? [e.payload.text] : []));

  it.each([
    { waited: "build it", typed: null, setup: NO_SETUP, gets: "build it\n\nand test it" },
    { waited: "build it", typed: null, setup: { command: "exit 0", files: [] }, gets: "build it\n\nand test it" },
    { waited: null, typed: "go", setup: NO_SETUP, gets: "and test it\n\ngo" },
    { waited: null, typed: "go", setup: { command: "exit 0", files: [] }, gets: "and test it\n\ngo" },
    { waited: "build it", typed: "go", setup: NO_SETUP, gets: "build it\n\nand test it\n\ngo" },
    { waited: "build it", typed: "go", setup: { command: "exit 0", files: [] }, gets: "build it\n\nand test it\n\ngo" },
  ])("reaches the agent (waited: $waited, typed: $typed, setup: $setup.command)", async ({ waited, typed, setup, gets }) => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo(), 5, setup);
    const t = await w.threads.create({ name: "A", agent: "codex", queued: waited ? queued(waited) : null });
    const { reached, go } = holdCopy(w.threads);
    const starting = typed ? w.runner.send(t.id, typed) : w.runner.start(t.id);
    await reached;
    await w.threads.queue(t.id, add("and test it"));
    go();
    await starting;
    expect(w.sent).toEqual([gets]);
    expect(await messages(w, t.id)).toEqual([gets]);
    expect(w.threads.get(t.id)).toMatchObject({ queued: null, askedBy: "coordinator" });
    await w.runner.dispose();
  });

  it("is in the message that could not be sent when making the copy fails", async () => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo());
    const t = await w.threads.create({ name: "A", agent: "codex", queued: queued("build it") });
    const { reached, go } = holdCopy(w.threads, "The disk is full.");
    const starting = w.runner.start(t.id);
    await reached;
    await w.threads.queue(t.id, add("and test it"));
    go();
    await starting;
    expect(await messages(w, t.id)).toEqual(["build it\n\nand test it"]);
    expect(w.threads.get(t.id)).toMatchObject({ queued: null, note: "The disk is full." });
    expect(w.sent).toEqual([]);
    await w.runner.dispose();
  });

  it("waits with what the user typed when the setup fails", async () => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo(), 5, { command: "exit 1", files: [] });
    const t = await w.threads.create({ name: "A", agent: "codex" });
    const { reached, go } = holdCopy(w.threads);
    const starting = w.runner.send(t.id, "go");
    await reached;
    await w.threads.queue(t.id, add("and test it"));
    go();
    await starting;
    expect(w.sent).toEqual([]);
    expect(w.threads.get(t.id)).toMatchObject({ setup: "failed", queued: { text: "and test it\n\ngo" } });
    await w.runner.dispose();
  });

  it("reaches the agent even when the task cannot be saved just then", async () => {
    const { threads, runner, sent, failed } = await windowOn(tempDir("ac-store-"), tempRepo(), 0);
    const t = await threads.create({ name: "A", agent: "codex", queued: queued("build it") });
    const { reached, go } = holdCopy(threads);
    const starting = runner.start(t.id);
    await reached;
    await threads.queue(t.id, add("and test it"));
    const { store } = threads as unknown as { store: { appendEvent(e: { type: string }): Promise<void>; saveThread(t: Thread): Promise<void> } };
    const append = store.appendEvent.bind(store);
    const save = store.saveThread.bind(store);
    store.appendEvent = async (e) => {
      if (e.type === "user-message") {
        store.saveThread = async () => {
          store.saveThread = save;
          throw new Error("The file is in use.");
        };
      }
      await append(e);
    };
    failed.expected = true;
    go();
    await starting;
    expect(failed.errors.map((err) => err.message)).toEqual(["The file is in use."]);
    expect(sent).toEqual(["build it\n\nand test it"]);
    await runner.dispose();
  });

  it.each(["copy", "agent"])("waits when the %s fails, and the message that did not get through is still reported", async (fails) => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo(), 0);
    const t = await w.threads.create({ name: "A", agent: "codex", place: "read-only", queued: queued("build it") });
    if (fails === "copy") {
      w.threads.prepare = async () => {
        throw new Error("No.");
      };
      const say = w.threads.say.bind(w.threads);
      w.threads.say = async (...args) => {
        await say(...args);
        return w.threads.queue(t.id, add("and test it"));
      };
    } else {
      w.adapter.start = async () => {
        await w.threads.queue(t.id, add("and test it"));
        throw new Error("No.");
      };
    }
    await w.runner.start(t.id);
    expect(await messages(w, t.id)).toEqual(["build it"]);
    expect(w.threads.get(t.id).queued?.text).toBe("and test it");
    expect(w.finished).toEqual([[t.id, "failed"]]);
    await w.runner.dispose();
  });

  it("is returned with what another window did before it", async () => {
    const repo = tempRepo();
    const root = tempDir("ac-store-");
    const one = await windowOn(root, repo, 0);
    const t = await one.threads.create({ name: "A", agent: "codex", place: "read-only" });
    const two = await windowOn(root, repo, 0);
    await two.threads.rename(t.id, "B");
    expect((await one.threads.queue(t.id, add("and test it"))).events.map((e) => e.type)).toEqual(["thread-renamed", "queued"]);
    await Promise.all([one.runner.dispose(), two.runner.dispose()]);
  });

  it("comes next when another window adds it just before the message is written down", async () => {
    const repo = tempRepo();
    const root = tempDir("ac-store-");
    const one = await windowOn(root, repo, 0);
    const t = await one.threads.create({ name: "A", agent: "codex", place: "read-only", queued: queued("build it") });
    const two = await windowOn(root, repo, 0);
    const { store } = one.threads as unknown as { store: { appendEvent(e: { type: string }): Promise<void> } };
    const append = store.appendEvent.bind(store);
    store.appendEvent = async (e) => {
      if (e.type === "user-message") {
        store.appendEvent = append;
        await two.threads.queue(t.id, add("and test it"));
      }
      await append(e);
    };
    await one.runner.start(t.id);
    expect(one.sent).toEqual(["build it"]);
    expect(one.threads.get(t.id).queued).toEqual(add("and test it"));
    one.agents[0]!.event(started("1"));
    one.agents[0]!.event(ended("1"));
    await expect.poll(() => one.runner.isBusy(t.id)).toBe(false);
    await one.runner.start(t.id);
    expect(one.sent).toEqual(["build it", "and test it"]);
    await Promise.all([one.runner.dispose(), two.runner.dispose()]);
  });

  it("is kept when two windows add at the same moment", async () => {
    const repo = tempRepo();
    const root = tempDir("ac-store-");
    const one = await windowOn(root, repo, 0);
    const t = await one.threads.create({ name: "A", agent: "codex", place: "read-only", queued: queued("build it") });
    const two = await windowOn(root, repo, 0);
    const { store } = one.threads as unknown as { store: { appendEvent(e: unknown): Promise<void> } };
    const append = store.appendEvent.bind(store);
    store.appendEvent = async (e) => {
      store.appendEvent = append;
      await two.threads.queue(t.id, add("and test it"));
      await append(e);
    };
    await one.threads.queue(t.id, add("and document it"));
    await two.runner.start(t.id);
    expect(two.sent).toEqual(["build it\n\nand test it\n\nand document it"]);
    await Promise.all([one.runner.dispose(), two.runner.dispose()]);
  });

  it("reaches the agent once, whatever two windows add as the task starts", async () => {
    const repo = tempRepo();
    const root = tempDir("ac-store-");
    const one = await windowOn(root, repo, 0);
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) ids.push((await one.threads.create({ name: `T${i}`, agent: "codex", place: "read-only", queued: queued(`${i} go`) })).id);
    const two = await windowOn(root, repo, 0);
    await Promise.all(
      ids.map(async (id, i) => {
        const pause = () => new Promise((r) => setTimeout(r, i * 2));
        await Promise.all([
          one.threads.queue(id, add(`${i} one`)),
          two.threads.queue(id, add(`${i} two`)),
          pause().then(() => one.runner.start(id)),
          pause().then(() => two.threads.queue(id, add(`${i} three`))),
        ]);
        // What came too late is still in the queue.
        await one.threads.sync(id);
        const waits = one.threads.get(id).queued?.text;
        const said = [...(await messages(one, id)), ...(waits ? [waits] : [])].join("\n\n").split("\n\n");
        expect(said.sort()).toEqual([`${i} go`, `${i} one`, `${i} three`, `${i} two`]);
      }),
    );
    await Promise.all([one.runner.dispose(), two.runner.dispose()]);
  });

  it("goes to an agent that knows the turn another window ran", async () => {
    const repo = tempRepo();
    const root = tempDir("ac-store-");
    const one = await windowOn(root, repo, 0);
    const t = await one.threads.create({ name: "A", agent: "codex", place: "read-only" });
    const two = await windowOn(root, repo, 0);
    const turn = async (w: Window, text: string) => {
      await w.runner.send(t.id, text);
      w.agents.at(-1)!.event(started(text));
      w.agents.at(-1)!.event(ended(text));
      await expect.poll(() => w.runner.isBusy(t.id)).toBe(false);
    };
    await turn(one, "first");
    // Its own turns are no reason to start the agent again.
    await turn(one, "second");
    expect(one.agents).toHaveLength(1);
    await turn(two, "third");
    // This is where the first window reads of that turn.
    await one.threads.queue(t.id, add("and test it"));
    await one.runner.start(t.id);
    expect(one.agents).toHaveLength(2);
    expect(one.sent).toEqual(["first", "second", "and test it"]);
    await Promise.all([one.runner.dispose(), two.runner.dispose()]);
  });

  it.each([NO_SETUP, { command: "exit 0", files: [] }])("is not lost when the task goes on after a limit (setup: $command)", async (setup) => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo(), 0, setup);
    w.settings.autoResume = false;
    const t = await w.threads.create({ name: "A", agent: "codex", queued: queued("build it") });
    await w.runner.start(t.id);
    w.agents[0]!.event(started("1"));
    w.agents[0]!.event({ type: "turn-complete", payload: { turnId: "1", status: "failed", error: "Limit.", limit: { resetsAt: null } } } as AgentEvent);
    await expect.poll(() => w.threads.get(t.id).limited !== null && !w.runner.isBusy(t.id)).toBe(true);
    // Cleaned up meanwhile, so the copy is made again, and set up again.
    await w.threads.removeWorktree(t.id, "cleanup");
    const { reached, go } = holdCopy(w.threads);
    const resuming = w.runner.resume(t.id);
    await reached;
    await w.threads.queue(t.id, add("and test it"));
    go();
    await resuming;
    if (setup.command) {
      expect(w.sent).toEqual(["build it", "and test it"]);
      expect(w.threads.get(t.id).queued).toBeNull();
    } else {
      expect(w.sent).toEqual(["build it", GO_ON]);
      expect(w.threads.get(t.id).queued?.text).toBe("and test it");
    }
    await w.runner.dispose();
  });
});

describe("a message that waits is sent once", () => {
  const types = async (w: Awaited<ReturnType<typeof windowOn>>, id: string) => (await w.threads.events(id)).records.map((e) => e.type);
  /** Nothing has the task any more, and what comes next goes through. */
  async function takesTheNext(w: Awaited<ReturnType<typeof windowOn>>, id: string) {
    const agent = w.agents.at(-1)!;
    agent.event(started("last"));
    agent.event(ended("last"));
    await expect.poll(() => w.runner.isBusy(id)).toBe(false);
    expect(w.threads.leases.holds(id)).toBe(false);
    const before = w.sent.length;
    await w.runner.send(id, "one more");
    expect(w.sent.slice(before)).toEqual(["one more"]);
  }

  it.each(["read-only", "folder", "auto"] as const)("when the agent is restarted during a turn (%s)", async (place) => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo());
    const t = await w.threads.create({ name: "A", agent: "codex", place });
    await w.runner.send(t.id, "first");
    w.agents[0]!.event(started("1"));
    await expect.poll(() => w.threads.get(t.id).status).toBe("running");
    await w.threads.queue(t.id, queued("next"));
    await w.runner.restart(t.id);
    await expect.poll(() => w.sent).toEqual(["first", "next"]);
    await settled();
    expect(w.sent).toEqual(["first", "next"]);
    // The lease is still this window's, so no other one starts the task as well.
    expect(w.runner.isBusy(t.id)).toBe(true);
    expect(w.threads.leases.holds(t.id)).toBe(true);
    expect((await types(w, t.id)).filter((x) => x === "turn-complete")).toHaveLength(1);
    await takesTheNext(w, t.id);
    await w.runner.dispose();
  });

  it("when the agent is restarted while the message is on its way", async () => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo());
    const t = await w.threads.create({ name: "A", agent: "codex", queued: queued("go") });
    const { reached, go } = holdCopy(w.threads);
    const starting = w.runner.start(t.id);
    await reached;
    const restarting = w.runner.restart(t.id);
    await settled();
    expect(w.runner.isBusy(t.id)).toBe(true);
    go();
    await Promise.all([starting, restarting]);
    await settled();
    expect(w.sent).toEqual(["go"]);
    expect(w.agents).toHaveLength(1);
    await takesTheNext(w, t.id);
    await w.runner.dispose();
  });

  it.each(["read-only", "folder"] as const)("when the agent is restarted just as its turn begins (%s)", async (place) => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo());
    const t = await w.threads.create({ name: "A", agent: "codex", place });
    await w.runner.send(t.id, "first");
    w.agents[0]!.event(started("1"));
    await w.runner.restart(t.id);
    expect(w.threads.get(t.id).status).toBe("idle");
    expect(w.runner.isBusy(t.id)).toBe(false);
    expect(w.threads.leases.holds(t.id)).toBe(false);
    await w.threads.queue(t.id, queued("next"));
    w.runner.startQueued(5);
    await expect.poll(() => w.sent).toEqual(["first", "next"]);
    await takesTheNext(w, t.id);
    await w.runner.dispose();
  });

  it("when an agent that has nothing to do exits while the message is on its way", async () => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo());
    const t = await w.threads.create({ name: "A", agent: "codex", place: "read-only" });
    await w.runner.send(t.id, "first");
    w.agents[0]!.event(started("1"));
    w.agents[0]!.event(ended("1"));
    await expect.poll(() => w.runner.isBusy(t.id)).toBe(false);
    await w.threads.queue(t.id, queued("next"));
    const { reached, go } = holdCopy(w.threads);
    w.runner.startQueued(5);
    await reached;
    w.agents[0]!.closed();
    await settled();
    go();
    await expect.poll(() => w.sent).toEqual(["first", "next"]);
    await settled();
    expect(w.sent).toEqual(["first", "next"]);
    await takesTheNext(w, t.id);
    await w.runner.dispose();
  });

  it("when an agent exits in the middle of its turn, as the turn is let go of", async () => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo());
    const t = await w.threads.create({ name: "A", agent: "codex", place: "folder" });
    await w.runner.send(t.id, "first");
    w.agents[0]!.event(started("1"));
    await expect.poll(() => w.threads.get(t.id).status).toBe("running");
    await w.threads.queue(t.id, queued("next"));
    // The first of the two ends takes longer to let go than the second one.
    const release = w.threads.leases.release.bind(w.threads.leases);
    let slow = true;
    w.threads.leases.release = async (id) => {
      const wait = slow;
      slow = false;
      if (wait) await settled();
      return release(id);
    };
    w.agents[0]!.event({ type: "turn-complete", payload: { turnId: "1", status: "failed", error: "Codex stopped." } } as AgentEvent);
    w.agents[0]!.closed();
    await expect.poll(() => w.sent).toEqual(["first", "next"]);
    await settled();
    await settled();
    expect(w.sent).toEqual(["first", "next"]);
    expect(w.threads.leases.holds(t.id)).toBe(true);
    await takesTheNext(w, t.id);
    await w.runner.dispose();
  });

  it.each(["Start", "queue"])("when it is stopped while its copy is made, and then started again (%s)", async (by) => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo());
    const t = await w.threads.create({ name: "A", agent: "codex", queued: queued("go") });
    const { reached, go } = holdCopy(w.threads);
    const starting = w.runner.start(t.id);
    await reached;
    await w.runner.interrupt(t.id);
    const again = by === "Start" ? w.runner.start(t.id) : w.runner.startQueued(5);
    await settled();
    go();
    await Promise.all([starting, again]);
    await settled();
    // Only the user's own click goes against their Stop.
    expect(w.sent).toEqual(by === "Start" ? ["go"] : []);
    if (by === "Start") return takesTheNext(w, t.id).then(() => w.runner.dispose());
    // What was not sent is in the log, as with a task that is stopped while its agent starts.
    expect((await types(w, t.id)).slice(-2)).toEqual(["user-message", "turn-complete"]);
    expect(w.agents).toHaveLength(0);
    expect(w.threads.get(t.id)).toMatchObject({ status: "idle", queued: null });
    expect(w.activity.at(-1)).toBeNull();
    expect(w.finished).toEqual([]);
    expect(w.runner.isBusy(t.id)).toBe(false);
    await w.runner.send(t.id, "go on");
    expect(w.sent).toEqual(["go on"]);
    await w.runner.dispose();
  });

  it("when a click on Start came before the Stop", async () => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo());
    const t = await w.threads.create({ name: "A", agent: "codex", queued: queued("go") });
    const { reached, go } = holdCopy(w.threads);
    w.runner.startQueued(5);
    await reached;
    const click = w.runner.start(t.id);
    await w.runner.interrupt(t.id);
    go();
    expect(await click).toBe(true);
    await settled();
    expect(w.sent).toEqual([]);
    await w.runner.dispose();
  });

  it("when it is stopped just before its setup begins, and waits for the user then", async () => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo(), 5, { command: "exit 0", files: [] });
    const t = await w.threads.create({ name: "A", agent: "codex", queued: queued("go") });
    const { reached, go } = holdCopy(w.threads);
    const starting = w.runner.start(t.id);
    await reached;
    await w.runner.interrupt(t.id);
    go();
    await starting;
    await settled();
    expect(w.sent).toEqual([]);
    expect(w.threads.get(t.id)).toMatchObject({ setup: "failed", note: "Setup was stopped.", queued: { text: "go" } });
    await w.runner.start(t.id, "confirmed");
    expect(w.sent).toEqual(["go"]);
    await w.runner.dispose();
  });

  it("and not taken back as well, when the agent begins a turn by itself while it is on its way", async () => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo());
    const t = await w.threads.create({ name: "A", agent: "codex", place: "read-only" });
    await w.runner.send(t.id, "first");
    w.agents[0]!.event(started("1"));
    w.agents[0]!.event(ended("1"));
    await expect.poll(() => w.runner.isBusy(t.id)).toBe(false);
    await w.threads.queue(t.id, queued("next"));
    const { reached, go } = holdCopy(w.threads);
    const starting = w.runner.start(t.id);
    await reached;
    w.agents[0]!.event(started("2"));
    await expect.poll(() => w.threads.get(t.id).status).toBe("running");
    expect((await w.runner.takeBack(t.id)).text).toBeNull();
    w.agents[0]!.event(ended("2"));
    await expect.poll(() => w.threads.get(t.id).status).toBe("idle");
    go();
    await starting;
    expect(w.sent).toEqual(["first", "next"]);
    await takesTheNext(w, t.id);
    await w.runner.dispose();
  });

  it("when the agent is restarted during a turn that it began by itself while the message is on its way", async () => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo());
    const t = await w.threads.create({ name: "A", agent: "codex", place: "read-only" });
    await w.runner.send(t.id, "first");
    w.agents[0]!.event(started("1"));
    w.agents[0]!.event(ended("1"));
    await expect.poll(() => w.runner.isBusy(t.id)).toBe(false);
    await w.threads.queue(t.id, queued("next"));
    const sync = w.threads.sync.bind(w.threads);
    let go = () => {};
    const gate = new Promise<void>((r) => (go = r));
    w.threads.sync = async (id) => {
      await gate;
      return sync(id);
    };
    const starting = w.runner.start(t.id);
    w.agents[0]!.event(started("2"));
    await expect.poll(() => w.threads.get(t.id).status).toBe("running");
    const restarting = w.runner.restart(t.id);
    await expect.poll(() => w.threads.get(t.id).status).toBe("idle");
    go();
    await Promise.all([starting, restarting]);
    expect(w.sent).toEqual(["first", "next"]);
    await takesTheNext(w, t.id);
    await w.runner.dispose();
  });

  it("or taken back, when its agent exits meanwhile", async () => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo());
    const t = await w.threads.create({ name: "A", agent: "codex", place: "read-only", queued: queued("go") });
    const takeBack = w.threads.takeBack.bind(w.threads);
    w.threads.takeBack = async (...args) => {
      await w.runner.stop(t.id);
      w.runner.startQueued(5);
      await settled();
      return takeBack(...args);
    };
    expect((await w.runner.takeBack(t.id)).text).toBe("go");
    await settled();
    expect(w.sent).toEqual([]);
    expect(w.runner.isBusy(t.id)).toBe(false);
    await w.runner.dispose();
  });
});

describe("closing the project while a copy is being made", () => {
  it.each([false, true])("starts no agent afterwards, and keeps the message (it waited: %s)", async (waited) => {
    const { threads, runner, agents } = await windowOn(tempDir("ac-store-"), tempRepo(), 0);
    const t = await threads.create({ name: "A", agent: "codex", queued: queued("go") });
    const { go } = holdCopy(threads);
    const sending = waited ? runner.start(t.id) : runner.send(t.id, "more");
    const outcome = sending.then(() => null, (err: Error) => err.message);
    await expect.poll(() => runner.isBusy(t.id)).toBe(true);
    // A refresh meanwhile keeps this runner, so that no other one takes the task as well.
    expect(runner.hasSessions()).toBe(true);
    await runner.dispose();
    go();
    expect(await outcome).toEqual(waited ? null : expect.stringMatching(/closed before/));
    expect(agents).toHaveLength(0);
    expect(threads.get(t.id).queued?.text).toBe("go");
  });
});

describe("closing the project just as a message is written down", () => {
  it("starts no agent afterwards", async () => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo(), 0);
    const t = await w.threads.create({ name: "A", agent: "codex", place: "read-only", queued: queued("go") });
    const say = w.threads.say.bind(w.threads);
    let closing: Promise<void> | undefined;
    w.threads.say = async (...args) => {
      const said = await say(...args);
      closing = w.runner.dispose();
      return said;
    };
    await w.runner.start(t.id);
    await closing;
    expect(w.agents).toHaveLength(0);
    expect(w.threads.get(t.id)).toMatchObject({ status: "idle", queued: null });
    expect((await w.threads.events(t.id)).records.at(-1)?.type).toBe("turn-complete");
  });
});

describe("closing the project while an agent is restarted", () => {
  it("starts no agent afterwards", async () => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo(), 0);
    const t = await w.threads.create({ name: "A", agent: "codex" });
    const { reached, go } = holdCopy(w.threads);
    const restarting = w.runner.restart(t.id);
    await reached;
    await w.runner.dispose();
    go();
    await restarting;
    expect(w.agents).toHaveLength(0);
  });
});

describe("when the plan runs out", () => {
  afterEach(() => void vi.useRealTimers());
  const HOUR = 60 * 60_000;
  const inAnHour = () => new Date(Date.now() + HOUR).toISOString();
  const ranOut = (turnId: string, resetsAt: string | null) =>
    ({ type: "turn-complete", payload: { turnId, status: "failed", error: "You've hit your usage limit.", limit: { resetsAt } } }) as AgentEvent;
  const said = { type: "agent-message", payload: { itemId: "1", text: "On it." } } as AgentEvent;
  /** Only the clock moves: files and processes go on as they are. */
  const later = (ms: number) => vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });
  type Window = Awaited<ReturnType<typeof windowOn>>;
  type Made = Awaited<ReturnType<Window["threads"]["create"]>>;

  /** Two tasks at work and one that waits, from the coordinator, with room for two. */
  async function atWork(w: Window) {
    const make = (name: string) => w.threads.create({ name, agent: "codex", place: "read-only", queued: { text: name, by: "coordinator", after: null } });
    const a = await make("A");
    w.runner.startQueued(2);
    await expect.poll(() => w.agents.length).toBe(1);
    const b = await make("B");
    w.runner.startQueued(2);
    await expect.poll(() => w.agents.length).toBe(2);
    w.agents.forEach((agent) => agent.event(started("1")));
    await expect.poll(() => [a, b].map((t) => w.threads.get(t.id).status)).toEqual(["running", "running"]);
    const c = await make("C");
    return { a, b, c };
  }
  const paused = (w: Window, t: Made) => expect.poll(() => w.threads.get(t.id).limited !== null && !w.runner.isBusy(t.id)).toBe(true);

  it("pauses what works, starts nothing that waits, and goes on with all of it after the reset", async () => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo(), 2);
    const { a, b, c } = await atWork(w);
    const reset = inAnHour();
    w.agents[0]!.event(ranOut("1", reset));
    await paused(w, a);
    expect(w.runner.hold()).toEqual({ until: reset });
    // The other one was still being answered, and hears of it with its next step.
    w.agents[1]!.event(said);
    await settled();
    expect(w.runner.hold()).toEqual({ until: reset });
    w.agents[1]!.event(ranOut("1", reset));
    await paused(w, b);
    w.runner.startQueued(2);
    await settled();
    expect(w.sent).toEqual(["A", "B"]);
    expect(w.threads.get(c.id).queued).not.toBeNull();
    // Nobody is told that they ended, as they did not.
    expect(w.finished).toEqual([]);

    later(HOUR + 60_000);
    w.runner.startQueued(2);
    await expect.poll(() => w.sent).toEqual(["A", "B", GO_ON, GO_ON]);
    w.agents.forEach((agent) => (agent.event(started("2")), agent.event(said)));
    await expect.poll(() => w.threads.get(a.id)).toMatchObject({ status: "running", limited: null, askedBy: "coordinator" });
    w.agents[0]!.event(ended("2"));
    // Its slot goes to the one that waited, and the coordinator hears of its work now.
    await expect.poll(() => w.sent.at(-1)).toBe("C");
    expect(w.finished).toEqual([[a.id, "completed"]]);
    await w.runner.dispose();
  });

  it("says that it has to wait for the folder when the user goes on with it just as the queue does", async () => {
    const [repo, root] = [tempRepo(), tempDir("ac-store-")];
    const one = await windowOn(root, repo, 0);
    const a = await one.threads.create({ name: "A", agent: "codex", place: "folder" });
    await one.runner.send(a.id, "go");
    one.agents[0]!.event(started("1"));
    one.agents[0]!.event(ranOut("1", inAnHour()));
    await paused(one, a);
    const b = await one.threads.create({ name: "B", agent: "codex", place: "folder" });
    const two = await windowOn(root, repo, 0);
    later(HOUR + 60_000);
    await one.runner.send(b.id, "edit");
    two.runner.startQueued(5);
    expect(two.runner.isBusy(a.id)).toBe(true);
    expect(await two.runner.resume(a.id)).toBe(false);
    expect(two.threads.get(a.id).limited).not.toBeNull();
    await Promise.all([one.runner.dispose(), two.runner.dispose()]);
  });

  it("goes on once, in one of the windows that are open", async () => {
    const [repo, root] = [tempRepo(), tempDir("ac-store-")];
    const one = await windowOn(root, repo, 0);
    const a = await one.threads.create({ name: "A", agent: "codex", place: "read-only" });
    await one.runner.send(a.id, "go");
    one.agents[0]!.event(started("1"));
    one.agents[0]!.event(ranOut("1", inAnHour()));
    await paused(one, a);
    // The second one knows of the hold from the log.
    const two = await windowOn(root, repo, 0);
    expect(two.runner.hold()).not.toBeNull();

    later(HOUR + 60_000);
    one.runner.startQueued(5);
    two.runner.startQueued(5);
    await settled();
    const [first, other] = one.sent.length > 1 ? [one, two] : [two, one];
    expect([...one.sent, ...two.sent]).toEqual(["go", GO_ON]);
    // It has ended before the other window looks again: that one must not go by its old copy.
    first.agents.at(-1)!.event(started("2"));
    first.agents.at(-1)!.event(ended("2"));
    await expect.poll(() => first.threads.get(a.id).limited === null && !first.runner.isBusy(a.id)).toBe(true);
    other.runner.startQueued(5);
    await settled();
    expect(one.sent.length + two.sent.length).toBe(2);
    expect((await one.threads.events(a.id)).records.filter((e) => e.type === "resumed")).toHaveLength(1);
    await Promise.all([one.runner.dispose(), two.runner.dispose()]);
  });

  it("leaves alone what the user has stopped, archived or marked as done, and what the setting says to", async () => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo(), 0);
    const made: Made[] = [];
    for (const name of ["Dropped", "Archived", "Done", "Kept"]) {
      const t = await w.threads.create({ name, agent: "codex", place: "read-only" });
      made.push(t);
      await w.runner.send(t.id, name);
      w.agents.at(-1)!.event(started("1"));
      w.agents.at(-1)!.event(ranOut("1", inAnHour()));
      await paused(w, t);
    }
    await w.threads.setAutoResume(made[0]!.id, false);
    await w.threads.archive(made[1]!.id);
    await w.threads.markDone(made[2]!.id, true);
    later(HOUR + 60_000);
    w.settings.autoResume = false;
    w.runner.startQueued(5);
    await settled();
    expect(w.sent).toHaveLength(4);
    w.settings.autoResume = true;
    w.runner.startQueued(5);
    await expect.poll(() => w.sent.length).toBe(5);
    await settled();
    expect(w.sent).toHaveLength(5);
    expect(w.runner.isBusy(made[3]!.id)).toBe(true);
    // The user can still have the first one go on.
    expect(await w.runner.resume(made[0]!.id)).toBe(true);
    expect(w.sent).toHaveLength(6);
    await w.runner.dispose();
  });

  it("waits a little and tries again when it is refused right after the reset", async () => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo(), 0);
    const a = await w.threads.create({ name: "A", agent: "codex", place: "read-only" });
    await w.runner.send(a.id, "go");
    w.agents[0]!.event(started("1"));
    w.agents[0]!.event(ranOut("1", inAnHour()));
    await paused(w, a);
    later(HOUR + 60_000);
    for (const [n, minutes] of [2, 5, 15].entries()) {
      w.runner.startQueued(5);
      await expect.poll(() => w.sent.length).toBe(n + 2);
      w.agents[0]!.event(started(`r${n}`));
      w.agents[0]!.event(ranOut(`r${n}`, null));
      await paused(w, a);
      w.runner.startQueued(5);
      await settled();
      expect(w.sent).toHaveLength(n + 2);
      later(minutes * 60_000 + 20_000);
    }
    w.runner.startQueued(5);
    await expect.poll(() => w.sent.length).toBe(5);
    w.agents[0]!.event(started("last"));
    w.agents[0]!.event(ranOut("last", null));
    await paused(w, a);
    later(24 * HOUR);
    w.runner.startQueued(5);
    await settled();
    expect(w.sent).toHaveLength(5);
    await w.runner.dispose();
  });

  it("keeps the queue waiting without a time until a turn goes through again", async () => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo(), 2);
    const { a, b, c } = await atWork(w);
    w.agents[0]!.event(ranOut("1", null));
    w.agents[1]!.event(ranOut("1", null));
    await paused(w, a);
    await paused(w, b);
    later(24 * HOUR);
    w.runner.startQueued(2);
    await settled();
    expect([w.runner.hold(), w.sent]).toEqual([{ until: null }, ["A", "B"]]);
    // The user has bought more, and says so by going on with one of them.
    await w.runner.resume(a.id);
    w.agents[0]!.event(started("2"));
    w.agents[0]!.event(said);
    await expect.poll(() => w.runner.hold()).toBeNull();
    w.runner.startQueued(2);
    await expect.poll(() => w.threads.get(c.id).queued).toBeNull();
    await w.runner.dispose();
  });

  it("goes by when each turn began, in whatever order it hears of them", async () => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo(), 0);
    const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
    const [soon, late] = [at(60), at(600)];
    w.runner.planRanOut(late, at(-10));
    // A conversation from before that, read when the project opens, says nothing about it.
    w.runner.noteTurn("chat", "began", at(-60));
    w.runner.noteTurn("chat", "worked", at(-59));
    expect(w.runner.hold()).toEqual({ until: late });
    // Neither no time nor an earlier one takes away what is known.
    w.runner.planRanOut(null, at(-9));
    w.runner.planRanOut(soon, at(-8));
    expect(w.runner.hold()).toEqual({ until: late });
    w.runner.noteTurn("chat", "began", at(-5));
    w.runner.noteTurn("chat", "worked", at(-4));
    expect(w.runner.hold()).toBeNull();
    // Heard late, it is old news.
    w.runner.planRanOut(late, at(-10));
    expect(w.runner.hold()).toBeNull();
    await w.runner.dispose();
  });

  it("holds nothing back after a restart for a limit that is over", async () => {
    const [repo, root] = [tempRepo(), tempDir("ac-store-")];
    const w = await windowOn(root, repo, 0);
    const [a, b] = [await w.threads.create({ name: "A", agent: "codex", place: "read-only" }), await w.threads.create({ name: "B", agent: "codex", place: "read-only" })];
    await w.runner.send(a.id, "go");
    w.agents[0]!.event(started("1"));
    w.agents[0]!.event(ranOut("1", inAnHour()));
    await paused(w, a);
    const held = async () => {
      const next = await windowOn(root, repo, 0);
      const hold = next.runner.hold();
      await next.runner.dispose();
      return hold !== null;
    };
    expect(await held()).toBe(true);
    // More was bought, as another task shows.
    await settled();
    await w.runner.send(b.id, "go");
    w.agents[1]!.event(started("1"));
    w.agents[1]!.event(said);
    w.agents[1]!.event(ended("1"));
    await expect.poll(() => w.runner.isBusy(b.id)).toBe(false);
    expect(await held()).toBe(false);
    await w.runner.dispose();
  });

  it("holds back only what would use the model that ran out", async () => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo(), 0);
    const small = { model: "small", effort: null };
    const a = await w.threads.create({ name: "A", agent: "codex", place: "read-only", model: small });
    await w.runner.send(a.id, "A");
    w.agents[0]!.event(started("1"));
    w.agents[0]!.event({ type: "turn-complete", payload: { turnId: "1", status: "failed", error: "limit", limit: { resetsAt: inAnHour(), model: "small" } } } as AgentEvent);
    await paused(w, a);
    const queued = (name: string) => ({ name, agent: "codex" as const, place: "read-only" as const, queued: { text: name, by: "coordinator" as const, after: null } });
    await w.threads.create({ ...queued("Same"), model: small });
    await w.threads.create(queued("Other"));
    expect(w.runner.hold()).toBeNull();
    w.runner.startQueued(5);
    await expect.poll(() => w.sent).toEqual(["A", "Other"]);
    await settled();
    expect(w.sent).toHaveLength(2);
    await w.runner.dispose();
  });

  it("does not try a second time by itself when the agent cannot be started any more", async () => {
    const w = await windowOn(tempDir("ac-store-"), tempRepo(), 0);
    const a = await w.threads.create({ name: "A", agent: "codex", place: "folder" });
    await w.threads.record(a.id, [{ type: "turn-started", payload: { turnId: "1" } }, { type: "turn-complete", payload: { turnId: "1", status: "failed", error: "limit", limit: { resetsAt: inAnHour() } } }]);
    const broken = new AgentRunner(w.threads, () => null, { changed: () => undefined, delta: () => undefined, activity: () => undefined, failed: () => undefined, autoResume: () => true });
    later(HOUR + 60_000);
    broken.startQueued(5);
    await expect.poll(() => w.threads.get(a.id)).toMatchObject({ status: "idle", limited: null, note: "codex cannot run tasks yet." });
    await broken.dispose();
  });
});
