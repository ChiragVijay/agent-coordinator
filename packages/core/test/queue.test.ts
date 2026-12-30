import { describe, expect, it } from "vitest";
import { cannotStart, type Thread, waitsFor } from "../src/index";
import { git, tempDir, tempRepo } from "./helpers";
import { openWorkspace } from "../src/node/index";

const t = (over: Partial<Thread>): Thread => ({ id: "t", place: "auto", status: "idle", queued: null, merged: null, ...over }) as Thread;
const queued = (after: string | null = null) => ({ text: "go", by: "coordinator" as const, after });
const merged = { commit: "c", into: "main", at: "", tip: "" };

describe("what a queued thread waits for", () => {
  it("the merge of the one it builds on, or its end when there is nothing to merge", () => {
    const docs = t({ id: "docs", queued: queued("fix") });
    const until = (fix: Thread) => waitsFor(docs, [docs, fix])?.until ?? null;
    expect(until(t({ id: "fix" }))).toBe("merged");
    expect(until(t({ id: "fix", merged }))).toBeNull();
    expect(until(t({ id: "fix", place: "read-only", status: "running" }))).toBe("done");
    expect(until(t({ id: "fix", place: "read-only", queued: queued() }))).toBe("done");
    expect(until(t({ id: "fix", place: "read-only" }))).toBeNull();
    // Its message was taken back before an agent saw it, so there is nothing to build on yet.
    expect(until(t({ id: "fix", place: "read-only", takenBack: true, agentSessionId: null }))).toBe("done");
    expect(until(t({ id: "fix", place: "read-only", takenBack: true, agentSessionId: "s" }))).toBeNull();
    expect(waitsFor(docs, [docs])).toBeNull();
  });

  it("nothing that can still come, once the one it builds on was put away before that", () => {
    const docs = t({ id: "docs", queued: queued("fix") });
    const until = (fix: Thread) => waitsFor(docs, [docs, fix])?.until ?? null;
    expect(until(t({ id: "fix", status: "archived", discarded: true }))).toBe("never");
    expect(until(t({ id: "fix", status: "archived" }))).toBe("never");
    expect(until(t({ id: "fix", status: "archived", queued: queued() }))).toBe("never");
    expect(until(t({ id: "fix", status: "archived", place: "read-only", queued: queued() }))).toBe("never");
    // These got where they had to before they were archived.
    expect(until(t({ id: "fix", status: "archived", merged }))).toBeNull();
    expect(until(t({ id: "fix", status: "archived", place: "read-only" }))).toBeNull();
    // Started anyway: its copy may still have to be set up, which is another matter.
    expect(waitsFor({ ...docs, worktreePath: "/copy", setup: "failed" }, [t({ id: "fix", status: "archived" })])).toBeNull();
    expect(waitsFor({ ...docs, worktreePath: null, setup: "failed" }, [t({ id: "fix", status: "archived" })])).toBeNull();
    // Nothing waits any more once it has started.
    expect(cannotStart(t({ id: "docs" }), [t({ id: "fix", status: "archived" })])).toBe(false);
  });

  it("the user's folder, which one thread at a time edits", () => {
    const mine = t({ id: "mine", place: "folder", queued: queued() });
    expect(waitsFor(mine, [mine, t({ id: "x", place: "folder", status: "awaiting-approval" })])?.until).toBe("folder");
    expect(waitsFor(mine, [mine, t({ id: "x", place: "folder" }), t({ id: "y", place: "read-only", status: "running" })])).toBeNull();
  });
});

describe("threads without a copy, and queued ones", () => {
  async function setup(repo = tempRepo()) {
    const ws = await openWorkspace({ root: tempDir("ac-store-"), mode: "extension", name: "demo", repoRoot: repo });
    return { repo, threads: ws.threads! };
  }

  it("work in the user's folder without a worktree, and can be archived and restored", async () => {
    const { repo, threads } = await setup();
    for (const place of ["read-only", "folder"] as const) {
      const made = await threads.create({ name: place, agent: "codex", place });
      expect(made).toMatchObject({ place, worktreePath: null, branch: null });
      expect((await threads.prepare(made.id)).cwd).toBe(repo);
      await threads.archive(made.id);
      expect((await threads.restore(made.id)).status).toBe("idle");
    }
    expect(git(repo, "worktree", "list").trim().split("\n")).toHaveLength(1);
  });

  it("get their copy when they start, with what was merged by then", async () => {
    const { repo, threads } = await setup();
    const made = await threads.create({ name: "Docs", agent: "codex", queued: queued() });
    expect(made.worktreePath).toBeNull();
    git(repo, "commit", "--allow-empty", "-m", "merged meanwhile");
    const { thread, cwd } = await threads.prepare(made.id);
    expect(thread).toMatchObject({ worktreePath: cwd, branch: "ac/docs", baseBranch: "main", queued: { text: "go" } });
    expect(git(cwd, "log", "-1", "--format=%s").trim()).toBe("merged meanwhile");
  });

  it("wait again when the one they build on is restored, and not when it was discarded", async () => {
    const { threads } = await setup();
    const fix = await threads.create({ name: "Fix", agent: "codex" });
    const docs = await threads.create({ name: "Docs", agent: "codex", queued: queued(fix.id) });
    const until = () => waitsFor(threads.get(docs.id), threads.list())?.until;
    expect(until()).toBe("merged");
    await threads.archive(fix.id);
    expect(until()).toBe("never");
    await threads.restore(fix.id);
    expect(until()).toBe("merged");
    await threads.discard(fix.id);
    expect(until()).toBe("never");
    expect(threads.get(docs.id).queued).toMatchObject({ text: "go", after: fix.id });
  });

  it("keep a second message with the one that waits", async () => {
    const { threads } = await setup();
    const made = await threads.create({ name: "Docs", agent: "codex", queued: queued("fix") });
    const { thread } = await threads.queue(made.id, { text: "and this", by: "coordinator", after: null });
    expect(thread.queued).toEqual({ text: "go\n\nand this", by: "coordinator", after: "fix" });
  });
});
