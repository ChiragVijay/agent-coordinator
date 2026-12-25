import { appendFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { slugify } from "../src/ids";
import { Git } from "../src/node/git";
import { openWorkspace } from "../src/node/workspace";
import { git, tempDir, tempRepo } from "./helpers";

async function setup(mode: "extension" | "repo" = "extension", gitClient?: Git) {
  const repo = tempRepo();
  const root = mode === "repo" ? path.join(repo, ".coordinator") : tempDir("ac-store-");
  const ws = await openWorkspace({ root, mode, name: "demo", repoRoot: repo, ...(gitClient ? { git: gitClient } : {}) });
  if (!ws.threads) throw new Error("expected threads");
  return { repo, root, ws, threads: ws.threads };
}

/** The default worktree folder: next to the repository, named after it. */
const besideRepo = (repo: string, id: string) => path.join(`${repo}.worktrees`, id);

const branches = (repo: string) => git(repo, "branch", "--format=%(refname:short)").trim().split("\n");

describe("ThreadService", () => {
  it("creates a thread in its own worktree on a new branch", async () => {
    const { repo, threads } = await setup();
    const t = await threads.create({ name: "Event log store", agent: "codex" });
    expect(t).toMatchObject({ id: "event-log-store", branch: "ac/event-log-store", baseBranch: "main", status: "idle" });
    expect(t.worktreePath).toBe(besideRepo(repo, "event-log-store"));
    expect(existsSync(path.join(t.worktreePath!, "README.md"))).toBe(true);
    expect(branches(repo)).toContain("ac/event-log-store");
  });

  it("gives duplicate names distinct ids and branches", async () => {
    const { threads } = await setup();
    const a = await threads.create({ name: "Spike", agent: "codex" });
    const b = await threads.create({ name: "Spike", agent: "acp:copilot" });
    expect([a.id, b.id]).toEqual(["spike", "spike-2"]);
    expect(b.branch).toBe("ac/spike-2");
  });

  it("rebuilds every thread from its log after a restart, even with the snapshot gone", async () => {
    const { repo, root, threads } = await setup();
    const t = await threads.create({ name: "Restart test", agent: "codex" });
    await threads.rename(t.id, "Restart test, renamed");
    await threads.archive(t.id);
    rmSync(path.join(root, "threads", `${t.id}.json`));

    const reopened = await openWorkspace({ root, mode: "extension", name: "demo", repoRoot: repo });
    const [loaded] = reopened.threads!.list();
    expect(loaded).toMatchObject({ id: t.id, name: "Restart test, renamed", status: "archived" });
    expect(existsSync(path.join(root, "threads", `${t.id}.json`))).toBe(true);

    const { records } = await reopened.threads!.events(t.id);
    expect(records.map((e) => e.type)).toEqual(["thread-created", "thread-renamed", "status-changed", "worktree-removed"]);
  });

  it("marks a thread as done once, and only while it is not working", async () => {
    const { threads } = await setup();
    const t = await threads.create({ name: "Settled", agent: "codex" });
    expect(await threads.markDone(t.id, true)).toMatchObject({ markedDone: true, status: "idle", worktreePath: t.worktreePath });
    await threads.markDone(t.id, true);
    expect((await threads.events(t.id)).records.filter((e) => e.type === "marked-done")).toHaveLength(1);
    await threads.record(t.id, [{ type: "turn-started", payload: { turnId: "u" } }]);
    expect(threads.get(t.id).markedDone).toBe(false);
    await expect(threads.markDone(t.id, true)).rejects.toThrow(/is working/);
  });

  it("archives a clean thread by removing its worktree but keeping its branch", async () => {
    const { repo, threads } = await setup();
    const t = await threads.create({ name: "Clean", agent: "codex" });
    const archived = await threads.archive(t.id);
    expect(archived).toMatchObject({ status: "archived", worktreePath: null, branch: "ac/clean", keptReason: null });
    expect(existsSync(t.worktreePath!)).toBe(false);
    expect(branches(repo)).toContain("ac/clean");

    const restored = await threads.restore(t.id);
    expect(restored.status).toBe("idle");
    expect(existsSync(path.join(restored.worktreePath!, "README.md"))).toBe(true);
  });

  it("keeps a worktree with uncommitted changes when archiving, and says why", async () => {
    const { threads } = await setup();
    const t = await threads.create({ name: "Dirty", agent: "codex" });
    writeFileSync(path.join(t.worktreePath!, "wip.txt"), "work in progress");
    const archived = await threads.archive(t.id);
    expect(archived.status).toBe("archived");
    expect(archived.worktreePath).toBe(t.worktreePath);
    expect(archived.keptReason).toMatch(/uncommitted changes/);
    expect(existsSync(path.join(t.worktreePath!, "wip.txt"))).toBe(true);
  });

  it("discards a thread: force-removes the worktree and deletes the branch", async () => {
    const { repo, threads } = await setup();
    const t = await threads.create({ name: "Throwaway", agent: "codex" });
    writeFileSync(path.join(t.worktreePath!, "wip.txt"), "x");
    git(t.worktreePath!, "add", ".");
    git(t.worktreePath!, "-c", "user.email=t@example.invalid", "-c", "user.name=T", "commit", "-q", "-m", "wip");
    const d = await threads.discard(t.id);
    expect(d).toMatchObject({ status: "archived", discarded: true, worktreePath: null, branch: null });
    expect(existsSync(t.worktreePath!)).toBe(false);
    expect(branches(repo)).not.toContain("ac/throwaway");
    await expect(threads.restore(t.id)).rejects.toThrow(/discarded/);
  });

  it("records the removed worktree even when git will not delete the branch", async () => {
    class StubbornGit extends Git {
      override async deleteBranch(): Promise<void> {
        throw new Error("branch is protected");
      }
    }
    const { repo, threads } = await setup("extension", new StubbornGit());
    const t = await threads.create({ name: "Half gone", agent: "codex" });
    await expect(threads.discard(t.id)).rejects.toThrow(/copy was removed, but git would not delete branch ac\/half-gone/);

    expect(existsSync(t.worktreePath!)).toBe(false);
    expect(branches(repo)).toContain("ac/half-gone");
    expect(threads.get(t.id)).toMatchObject({ status: "archived", discarded: true, worktreePath: null, branch: "ac/half-gone" });
    const { records } = await threads.events(t.id);
    expect(records.at(-1)).toMatchObject({ type: "worktree-removed", payload: { branchDeleted: false, discarded: true } });
  });

  it("treats a second discard as a no-op", async () => {
    const { threads } = await setup();
    const t = await threads.create({ name: "Twice", agent: "codex" });
    await threads.discard(t.id);
    await threads.discard(t.id);
    const { records } = await threads.events(t.id);
    expect(records.filter((e) => e.type === "worktree-removed")).toHaveLength(1);
  });

  it("reads a thread an earlier build paused as idle, so it can be used again", async () => {
    const { repo, root, threads } = await setup();
    const t = await threads.create({ name: "P", agent: "codex" });
    const paused = { v: 1, ts: new Date().toISOString(), threadId: t.id, type: "status-changed", payload: { status: "paused" } };
    appendFileSync(path.join(root, "threads", `${t.id}.jsonl`), `${JSON.stringify(paused)}\n`);

    const reopened = await openWorkspace({ root, mode: "extension", name: "demo", repoRoot: repo });
    expect(reopened.threads!.get(t.id).status).toBe("idle");
  });

  it("keeps worktrees out of the repository in repo mode too", async () => {
    const { repo, threads } = await setup("repo");
    const t = await threads.create({ name: "In repo", agent: "codex" });
    expect(t.worktreePath).toBe(besideRepo(repo, "in-repo"));
    const status = git(repo, "status", "--porcelain", "--untracked-files=all");
    expect(status).not.toMatch(/\.jsonl|threads\/in-repo\.json/);
    expect(status).toMatch(/\.coordinator\/memory\.md/);
  });

  it("uses the chosen worktree folder, and restores old threads there", async () => {
    const repo = tempRepo();
    const root = tempDir("ac-store-");
    const first = tempDir("ac-wt-");
    const ws = await openWorkspace({ root, mode: "extension", name: "demo", repoRoot: repo, worktreeRoot: first });
    const t = await ws.threads!.create({ name: "Moved", agent: "codex" });
    expect(t.worktreePath).toBe(path.join(first, "moved"));
    await ws.threads!.archive(t.id);

    const second = tempDir("ac-wt-");
    const reopened = await openWorkspace({ root, mode: "extension", name: "demo", repoRoot: repo, worktreeRoot: second });
    const restored = await reopened.threads!.restore(t.id);
    expect(restored.worktreePath).toBe(path.join(second, "moved"));
    expect(existsSync(path.join(second, "moved", "README.md"))).toBe(true);
  });

  it("explains that a repository without commits cannot have threads yet", async () => {
    const repo = tempDir("ac-empty-");
    git(repo, "init", "-q");
    const ws = await openWorkspace({ root: tempDir(), mode: "extension", name: "x", repoRoot: repo });
    await expect(ws.threads!.create({ name: "A", agent: "codex" })).rejects.toThrow(/no commits yet/);
  });
});

describe("slugify", () => {
  it("makes safe ids", () => {
    expect(slugify("Memory page UI!")).toBe("memory-page-ui");
    expect(slugify("Café  déjà vu")).toBe("cafe-deja-vu");
    expect(slugify("../../etc")).toBe("etc");
    expect(slugify("???")).toBe("task");
    expect(slugify("x".repeat(80))).toHaveLength(40);
    expect(slugify("CON")).toBe("con-task");
    expect(slugify("lpt1")).toBe("lpt1-task");
    expect(slugify("console")).toBe("console");
  });
});
