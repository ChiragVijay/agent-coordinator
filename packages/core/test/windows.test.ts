import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { machineKey } from "../src/node/lease";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { openWorkspace, projectFolderName } from "../src/node/workspace";
import { git, tempDir, tempRepo } from "./helpers";

/** Two VS Code windows on one repository: two workspaces on the same project folder. */
async function twoWindows() {
  const repo = tempRepo();
  const root = tempDir("ac-store-");
  const open = (window: string) => openWorkspace({ root, mode: "extension", name: "demo", repoRoot: repo, window });
  const a = (await open("window-a")).threads!;
  return { repo, root, a, open };
}

describe("several VS Code windows on one repository", () => {
  it("leaves a turn another window is running alone, and shows it as running there", async () => {
    const { a, open } = await twoWindows();
    const t = await a.create({ name: "Long job", agent: "codex" });
    expect(await a.leases.acquire(t.id)).toBeNull();
    await a.record(t.id, [{ type: "turn-started", payload: { turnId: "turn-1" } }]);

    // A second, third and fourth window open the same project while the turn runs.
    for (const window of ["window-b", "window-c", "window-d"]) {
      const other = (await open(window)).threads!;
      expect(other.get(t.id).status).toBe("running");
      expect(await other.runningElsewhere(t.id)).toBe(true);
      expect(await other.settleOrphans()).toEqual([]);
    }
    expect(a.get(t.id).status).toBe("running");
    expect(await a.runningElsewhere(t.id)).toBe(false);
    const { records } = await a.events(t.id);
    expect(records.some((e) => e.type === "turn-complete")).toBe(false);
  });

  it("follows another window's turn as its events arrive", async () => {
    const { a, open } = await twoWindows();
    const t = await a.create({ name: "Watch me", agent: "codex" });
    const b = (await open("window-b")).threads!;
    await a.leases.acquire(t.id);
    await a.record(t.id, [
      { type: "turn-started", payload: { turnId: "turn-1" } },
      { type: "agent-message", payload: { itemId: "m1", text: "Working on it" } },
    ]);
    const fresh = await b.sync(t.id);
    expect(fresh.map((e) => e.type)).toEqual(["turn-started", "agent-message"]);
    expect(b.get(t.id).status).toBe("running");
    expect(await b.sync(t.id)).toEqual([]);

    await a.record(t.id, [{ type: "turn-complete", payload: { turnId: "turn-1", status: "completed", error: null } }]);
    await a.leases.release(t.id);
    expect((await b.sync(t.id)).map((e) => e.type)).toEqual(["turn-complete"]);
    expect(b.get(t.id).status).toBe("idle");
    expect(await b.runningElsewhere(t.id)).toBe(false);
  });

  it("ends a turn as interrupted once the window running it has closed", async () => {
    const { root, a, open } = await twoWindows();
    const t = await a.create({ name: "Orphan", agent: "codex" });
    await a.record(t.id, [{ type: "turn-started", payload: { turnId: "turn-1" } }]);
    // The window that ran it is gone: its lease names a process that has ended.
    const ended = spawnSync(process.execPath, ["-e", ""]).pid!;
    mkdirSync(path.join(root, "live"), { recursive: true });
    const lease = { pid: ended, host: machineKey(), window: "closed", at: new Date().toISOString() };
    writeFileSync(path.join(root, "live", `${t.id}.json`), JSON.stringify(lease));

    const b = (await open("window-b")).threads!;
    expect(b.get(t.id).status).toBe("idle");
    const { records } = await b.events(t.id);
    expect(records.at(-1)).toMatchObject({ type: "turn-complete", payload: { status: "interrupted" } });
  });

  it("hands on what another window wrote when its turn ends in the middle of a look", async () => {
    const { a, open } = await twoWindows();
    const t = await a.create({ name: "Just done", agent: "codex" });
    await a.leases.acquire(t.id);
    await a.record(t.id, [{ type: "turn-started", payload: { turnId: "turn-1" } }]);
    const b = (await open("window-b")).threads!;

    expect(await b.sync(t.id)).toEqual([]);
    await a.record(t.id, [
      { type: "agent-message", payload: { itemId: "m1", text: "All done" } },
      { type: "turn-complete", payload: { turnId: "turn-1", status: "completed", error: null } },
    ]);
    await a.leases.release(t.id);
    const settled = await b.settleOrphans();
    expect(settled.map((s) => s.events.map((e) => e.type))).toEqual([["agent-message", "turn-complete"]]);
    expect(b.get(t.id).status).toBe("idle");
  });

  it("settles a turn later when its window closes after this one opened", async () => {
    const { a, open } = await twoWindows();
    const t = await a.create({ name: "Later", agent: "codex" });
    await a.leases.acquire(t.id);
    await a.record(t.id, [{ type: "turn-started", payload: { turnId: "turn-1" } }]);
    const b = (await open("window-b")).threads!;
    expect(await b.settleOrphans()).toEqual([]);
    // Window A goes away without finishing the turn.
    await a.leases.dispose();
    expect((await b.settleOrphans()).map((s) => s.id)).toEqual([t.id]);
    expect(b.get(t.id).status).toBe("idle");
    expect(await b.settleOrphans()).toEqual([]);
  });

  it("keeps both windows' changes to one thread, and finds threads made elsewhere", async () => {
    const { a, open } = await twoWindows();
    const t = await a.create({ name: "Shared", agent: "codex" });
    const b = (await open("window-b")).threads!;
    await a.rename(t.id, "Shared, renamed in A");
    // B has not looked since; its change still lands on top of A's.
    await b.archive(t.id);
    expect(b.get(t.id)).toMatchObject({ name: "Shared, renamed in A", status: "archived" });
    expect((await a.sync(t.id)).map((e) => e.type)).toEqual(["status-changed", "worktree-removed"]);
    expect(a.get(t.id).status).toBe("archived");

    const made = await b.create({ name: "Made in B", agent: "codex" });
    expect(a.has(made.id)).toBe(false);
    expect(await a.syncNew()).toEqual([made.id]);
    expect(a.get(made.id).name).toBe("Made in B");
  });
});

describe("two windows writing to one thread", () => {
  it("refuses to remove, archive, discard or merge while another window runs the turn", async () => {
    const { a, open } = await twoWindows();
    const t = await a.create({ name: "Hands off", agent: "codex" });
    const b = (await open("window-b")).threads!;
    // Window A starts a turn after B last looked, so B's own copy still says idle.
    await a.leases.acquire(t.id);
    await a.record(t.id, [{ type: "turn-started", payload: { turnId: "turn-1" } }]);
    expect(b.get(t.id).status).toBe("idle");
    const refused = /another VS Code window/;
    await expect(b.removeWorktree(t.id, { reason: "cleanup", deleteMergedBranch: true })).rejects.toThrow(refused);
    await expect(b.archive(t.id)).rejects.toThrow(refused);
    await expect(b.discard(t.id)).rejects.toThrow(refused);
    await expect(b.merge(t.id, { strategy: "squash", message: "x", removeWorktree: false, deleteBranch: false, archive: false })).rejects.toThrow(
      refused,
    );
    expect(existsSync(t.worktreePath!)).toBe(true);
  });

  it("never loses an event another window wrote while this one was writing", async () => {
    const { a, open } = await twoWindows();
    const t = await a.create({ name: "Interleaved", agent: "codex" });
    const b = (await open("window-b")).threads!;
    await a.record(t.id, [{ type: "agent-message", payload: { itemId: "m1", text: "one" } }]);
    // B writes on top of A's message without having synced; it reads A's message first.
    const renamed = await b.rename(t.id, "Interleaved, renamed");
    expect(renamed.name).toBe("Interleaved, renamed");
    // A's next write hands back B's rename too, in the log's order, before A's own event.
    const done = await a.record(t.id, [{ type: "agent-message", payload: { itemId: "m2", text: "two" } }]);
    expect(done.events.map((e) => e.type)).toEqual(["thread-renamed", "agent-message"]);
    expect(a.get(t.id).name).toBe("Interleaved, renamed");
    expect(await a.sync(t.id)).toEqual([]);
    expect((await b.sync(t.id)).map((e) => e.type)).toEqual(["agent-message"]);
    expect(JSON.stringify(a.get(t.id))).toBe(JSON.stringify(b.get(t.id)));
  });
});

describe("projectFolderName", () => {
  it("gives every folder of a repository, worktrees included, one project", async () => {
    const repo = tempRepo();
    const main = await projectFolderName(repo);
    expect(main).toMatch(/^[a-z0-9._-]+-[0-9a-f]{12}$/);
    expect(await projectFolderName(`${repo}${path.sep}`)).toBe(main);
    expect(await projectFolderName(realpathSync.native(repo))).toBe(main);
    // A different repository with the same folder name gets its own project.
    const other = path.join(tempDir("ac-other-"), path.basename(repo));
    mkdirSync(other);
    expect(await projectFolderName(other)).not.toBe(main);
  });

  it("ignores case on Windows, as its file system does", async () => {
    const a = await projectFolderName("C:\\Src\\My App", "win32");
    const b = await projectFolderName("c:/src/my app", "win32");
    expect(a).toBe(b);
    expect(a).toMatch(/^my-app-[0-9a-f]{12}$/);
  });
});

describe("Git.mainRoot from a worktree", () => {
  it("names the main checkout, so a worktree window opens the main project", async () => {
    const { Git } = await import("../src/node/git");
    const repo = tempRepo();
    const wt = path.join(tempDir("ac-wt-"), "side");
    git(repo, "worktree", "add", "-q", "-b", "side", wt);
    const g = new Git();
    const top = await g.repoRoot(wt);
    expect(path.relative(realpathSync.native(repo), realpathSync.native(await g.mainRoot(top!)))).toBe("");
    expect(await projectFolderName(await g.mainRoot(top!))).toBe(await projectFolderName(repo));
  });
});
