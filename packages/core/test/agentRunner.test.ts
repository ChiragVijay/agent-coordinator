import { describe, expect, it } from "vitest";
import type { AgentEvent, Queued } from "../src/index";
import { type AgentAdapter, AgentRunner, openWorkspace, type SessionListener } from "../src/node/index";
import { tempDir, tempRepo } from "./helpers";

const queued = (text: string): Queued => ({ text, by: "user", after: null });

/** A window on a project that starts up to `limit` waiting tasks by itself, with an agent that does only what the test has it report. */
async function windowOn(root: string, repo: string, limit = 5) {
  const threads = (await openWorkspace({ root, mode: "extension", name: "demo", repoRoot: repo })).threads!;
  const agents: SessionListener[] = [];
  const activity: (string | null)[] = [];
  const adapter = {
    start: async (o: { listener: SessionListener }) => {
      agents.push(o.listener);
      return { sessionId: `s-${agents.length}`, resumed: false, send: async () => undefined, interrupt: async () => undefined, respond: () => true, dispose: async () => undefined };
    },
  } as unknown as AgentAdapter;
  const runner: AgentRunner = new AgentRunner(threads, () => adapter, {
    changed: () => undefined,
    delta: () => undefined,
    activity: (_id, text) => void activity.push(text),
    freed: () => void (limit && runner.startQueued(limit)),
    failed: (_id, err) => {
      throw err;
    },
  });
  return { threads, runner, agents, activity };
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
    await settled();
    expect(threads.get(b.id).queued).toBeNull();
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
