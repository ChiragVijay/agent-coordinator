import { existsSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { Git } from "../src/node/git";
import { openWorkspace } from "../src/node/workspace";
import { defaultWorktreeRoot, displayPath, worktreeRoot } from "../src/node/worktrees";
import { git, tempDir, tempRepo } from "./helpers";

const home = path.resolve("/home/dev");
const repo = path.join(home, "code", "my-app");

describe("worktreeRoot", () => {
  it("defaults to a folder next to the repository, named after it", () => {
    expect(worktreeRoot(repo)).toBe(path.join(home, "code", "my-app.worktrees"));
    expect(worktreeRoot(repo, "  ")).toBe(path.join(home, "code", "my-app.worktrees"));
  });

  it("stays inside the repository when it sits at a drive root", () => {
    const root = path.parse(repo).root;
    expect(defaultWorktreeRoot(root)).toBe(path.join(root, ".worktrees"));
  });

  it("resolves a relative setting from the repository, and ~ from home", () => {
    expect(worktreeRoot(repo, ".worktrees")).toBe(path.join(repo, ".worktrees"));
    expect(worktreeRoot(repo, "../trees")).toBe(path.join(home, "code", "trees"));
    expect(worktreeRoot(repo, "~/worktrees", home)).toBe(path.join(home, "worktrees"));
    expect(worktreeRoot(repo, path.join(home, "abs"))).toBe(path.join(home, "abs"));
  });
});

describe("displayPath", () => {
  it("shows nearby folders relative to the repository", () => {
    expect(displayPath(worktreeRoot(repo), { repoRoot: repo, home })).toBe(path.join("..", "my-app.worktrees"));
    expect(displayPath(path.join(repo, ".worktrees"), { repoRoot: repo, home })).toBe(".worktrees");
  });

  it("shortens other folders in the home folder with ~", () => {
    expect(displayPath(path.join(home, "worktrees"), { repoRoot: repo, home })).toBe(`~${path.sep}worktrees`);
  });

  it("shows anything else in full", () => {
    const elsewhere = path.resolve("/srv/trees");
    expect(displayPath(elsewhere, { repoRoot: repo, home })).toBe(elsewhere);
  });
});

describe("Git.mainRoot", () => {
  it("is the repository itself in the main checkout", async () => {
    const r = tempRepo();
    expect(await new Git().mainRoot(r)).toBe(r);
  });

  it("is the main checkout from inside a linked worktree, so worktrees never nest", async () => {
    const r = tempRepo();
    const linked = path.join(tempDir(), "linked");
    git(r, "worktree", "add", "-q", "-b", "side", linked);
    // Compared as real paths: temp folders can be links (macOS) or short names (Windows).
    const main = await new Git().mainRoot(linked);
    expect(realpathSync.native(main)).toBe(realpathSync.native(r));
  });
});

describe("Git.checkouts", () => {
  it("names the folder each branch is checked out in, and leaves detached ones out", async () => {
    const r = tempRepo();
    const linked = path.join(tempDir(), "linked folder");
    const detached = path.join(tempDir(), "detached");
    git(r, "worktree", "add", "-q", "-b", "side", linked);
    git(r, "worktree", "add", "-q", "--detach", detached);
    const found = await new Git().checkouts(linked);
    const real = (p: string | undefined) => (p ? realpathSync.native(p) : p);
    expect(real(found.get("main"))).toBe(realpathSync.native(r));
    expect(real(found.get("side"))).toBe(realpathSync.native(linked));
    expect(found.size).toBe(2);
  });
});

describe("a window opened on a linked worktree", () => {
  async function open(from?: string) {
    const r = tempRepo();
    const linked = path.join(tempDir(), "feature");
    git(r, "worktree", "add", "-q", "-b", "feature", linked);
    const ws = await openWorkspace({ root: tempDir("ac-store-"), mode: "extension", name: "demo", repoRoot: r, from: from ?? linked });
    return { r, linked, threads: ws.threads! };
  }
  const opts = { strategy: "squash" as const, message: "Add notes", removeWorktree: true, deleteBranch: true, archive: false };

  it("starts threads from the worktree's branch and merges them back there, leaving the main folder alone", async () => {
    const { r, linked, threads } = await open();
    expect(await threads.startingBranch()).toBe("feature");
    const t = await threads.create({ name: "Notes", agent: "codex" });
    expect(t.baseBranch).toBe("feature");
    writeFileSync(path.join(t.worktreePath!, "notes.md"), "notes\n");

    const pre = await threads.preflight(t.id);
    expect(pre.blocking).toBeNull();
    expect(realpathSync.native(pre.target!)).toBe(realpathSync.native(linked));
    expect(pre.checks.find((c) => c.label.startsWith("feature is checked out in"))?.ok).toBe(true);

    const { result } = await threads.merge(t.id, opts);
    expect(result).toMatchObject({ ok: true, into: "feature" });
    expect(existsSync(path.join(linked, "notes.md"))).toBe(true);
    expect(existsSync(path.join(r, "notes.md"))).toBe(false);
    expect(git(r, "log", "-1", "--format=%s", "feature").trim()).toBe("Add notes");
    expect(git(r, "log", "-1", "--format=%s", "main").trim()).not.toBe("Add notes");
  });

  it("names untracked files in the way and uncommitted changes in that worktree, not the main folder", async () => {
    const { linked, threads } = await open();
    const t = await threads.create({ name: "Notes", agent: "codex" });
    writeFileSync(path.join(t.worktreePath!, "notes.md"), "thread\n");
    writeFileSync(path.join(linked, "notes.md"), "mine\n");
    let pre = await threads.preflight(t.id);
    expect(pre.blocking?.label).toBe("No untracked files in the way");
    expect(pre.blocking?.detail).toMatch(/feature has an untracked file/);
    rmSync(path.join(linked, "notes.md"));
    writeFileSync(path.join(linked, "README.md"), "# edited\n");
    pre = await threads.preflight(t.id);
    expect(pre.blocking?.detail).toMatch(/^1 file changed in .*feature/);
  });

  it("starts threads from the main folder when the window is on a thread's own worktree", async () => {
    const r = tempRepo();
    const root = tempDir("ac-store-");
    const first = (await openWorkspace({ root, mode: "extension", name: "demo", repoRoot: r })).threads!;
    const t = await first.create({ name: "One", agent: "codex" });
    const inThread = (await openWorkspace({ root, mode: "extension", name: "demo", repoRoot: r, from: t.worktreePath! })).threads!;
    expect(await inThread.startingBranch()).toBe("main");
    expect((await inThread.create({ name: "Two", agent: "codex" })).baseBranch).toBe("main");
  });

  it("never merges into a thread's worktree, even when it has the base branch checked out", async () => {
    const r = tempRepo();
    const threads = (await openWorkspace({ root: tempDir("ac-store-"), mode: "extension", name: "demo", repoRoot: r })).threads!;
    const a = await threads.create({ name: "A", agent: "codex" });
    const b = await threads.create({ name: "B", agent: "codex" });
    writeFileSync(path.join(a.worktreePath!, "a.txt"), "a\n");
    git(r, "checkout", "-q", "-b", "elsewhere");
    git(b.worktreePath!, "checkout", "-q", "main");
    const pre = await threads.preflight(a.id);
    expect(pre.target).toBeNull();
    expect(pre.blocking?.detail).toMatch(/only in a thread's worktree/);
    const { result } = await threads.merge(a.id, opts);
    expect(result.ok).toBe(false);
  });
});

describe("a window on a detached checkout or a deleted worktree", () => {
  it("refuses to start a thread from a detached commit, which it could never merge back into", async () => {
    const r = tempRepo();
    const detached = path.join(tempDir(), "detached");
    git(r, "worktree", "add", "-q", "--detach", detached);
    const threads = (await openWorkspace({ root: tempDir("ac-store-"), mode: "extension", name: "demo", repoRoot: r, from: detached })).threads!;
    expect(await threads.startingBranch()).toBeNull();
    await expect(threads.create({ name: "Notes", agent: "codex" })).rejects.toThrow(/detached commit/);
  });

  it("stops a merge into a worktree whose folder was deleted but not pruned", async () => {
    const r = tempRepo();
    const linked = path.join(tempDir(), "feature");
    git(r, "worktree", "add", "-q", "-b", "feature", linked);
    const threads = (await openWorkspace({ root: tempDir("ac-store-"), mode: "extension", name: "demo", repoRoot: r, from: linked })).threads!;
    const t = await threads.create({ name: "Notes", agent: "codex" });
    writeFileSync(path.join(t.worktreePath!, "notes.md"), "notes\n");
    rmSync(linked, { recursive: true, force: true });
    const pre = await threads.preflight(t.id);
    expect(pre.target).toBeNull();
    expect(pre.blocking?.detail).toMatch(/git worktree prune/);
    expect((await threads.merge(t.id, { strategy: "squash", message: "x", removeWorktree: false, deleteBranch: false, archive: false })).result.ok).toBe(false);
  });
});
