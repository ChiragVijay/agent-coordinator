import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { cleanupCandidates, folderSize, unneededCopies, whyRemovable } from "../src/node/cleanup";
import { nameFromTask } from "../src/index";
import { exists } from "../src/node/fsutil";
import { Git } from "../src/node/git";
import { mergePreflight, threadDiff } from "../src/node/review";
import { openWorkspace } from "../src/node/workspace";
import { branches, git, tempDir, tempRepo } from "./helpers";

async function setup() {
  const repo = tempRepo();
  const root = tempDir("ac-store-");
  const ws = await openWorkspace({ root, mode: "extension", name: "demo", repoRoot: repo });
  const threads = ws.threads!;
  const t = await threads.create({ name: "Parser", agent: "codex" });
  return { repo, root, threads, t, wt: t.worktreePath!, gitc: new Git() };
}

const opts = { strategy: "squash" as const, message: "Add the parser", removeWorktree: true, deleteBranch: true, archive: true };

describe("threadDiff", () => {
  it("shows committed, uncommitted and new files against the fork point", async () => {
    const { repo, threads, t, wt, gitc } = await setup();
    writeFileSync(path.join(wt, "README.md"), `${readFileSync(path.join(wt, "README.md"), "utf8")}more\n`);
    git(wt, "commit", "-qam", "edit readme");
    mkdirSync(path.join(wt, "src"));
    writeFileSync(path.join(wt, "src", "parser.ts"), "export const parse = 1;\n");
    // main moves on; the thread's diff still only shows the thread's own work.
    writeFileSync(path.join(repo, "other.txt"), "main\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "main work");

    const diff = await threadDiff(gitc, repo, threads.get(t.id));
    expect(diff?.files.map((f) => [f.path, f.kind, f.added, f.removed])).toEqual([
      ["README.md", "update", 1, 0],
      ["src/parser.ts", "add", 1, 0],
    ]);
  });

  it("reads edits to a file whose name has a space as an update, not a rename", async () => {
    const repo = tempRepo();
    writeFileSync(path.join(repo, "my notes.md"), "one\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "notes");
    const ws = await openWorkspace({ root: tempDir("ac-store-"), mode: "extension", name: "demo", repoRoot: repo });
    const t = await ws.threads!.create({ name: "Notes", agent: "codex" });
    writeFileSync(path.join(t.worktreePath!, "my notes.md"), "one\ntwo\n");

    const diff = await threadDiff(new Git(), repo, ws.threads!.get(t.id));
    expect(diff?.files.map((f) => [f.path, f.oldPath, f.kind, f.added])).toEqual([["my notes.md", null, "update", 1]]);
  });

  it("still reads the branch once the worktree is gone", async () => {
    const { repo, threads, t, wt, gitc } = await setup();
    writeFileSync(path.join(wt, "a.txt"), "a\n");
    git(wt, "add", ".");
    git(wt, "commit", "-qm", "a");
    await threads.archive(t.id);
    const diff = await threadDiff(gitc, repo, threads.get(t.id));
    expect(diff?.files.map((f) => f.path)).toEqual(["a.txt"]);
  });
});

describe("merge", () => {
  it.each(["squash", "merge"] as const)("has the whole task in the commit message, which the name cuts short (%s)", async (strategy) => {
    const { repo, threads } = await setup();
    const task = "In greeting.js, change the GREETING constant from Hello to Good morning.\n\n# Also\nKeep the tests green.";
    const t = await threads.create({ name: nameFromTask(task), agent: "codex" });
    expect(await threads.commitMessage(t.id)).toBe("In greeting.js, change the GREETING constant from…");
    await threads.record(t.id, [{ type: "user-message", payload: { text: task, by: "user" } }]);
    await threads.record(t.id, [{ type: "user-message", payload: { text: "Now the docs", by: "user" } }]);
    const message = await threads.commitMessage(t.id);
    writeFileSync(path.join(t.worktreePath!, "greeting.js"), "Good morning\n");
    expect((await threads.merge(t.id, { ...opts, strategy, message })).result.ok).toBe(true);
    expect(git(repo, "log", "-1", "--format=%s").trim()).toBe("In greeting.js, change the GREETING constant from…");
    expect(git(repo, "log", "-1", "--format=%b").trim()).toBe(task);
  });

  it("squashes the thread into main, committing its loose work first, then cleans up", async () => {
    const { repo, threads, t, wt } = await setup();
    writeFileSync(path.join(wt, "feature.txt"), "feature\n");
    const { result, events } = await threads.merge(t.id, opts);
    expect(result).toMatchObject({ ok: true, strategy: "squash", into: "main", worktreeRemoved: true, branchDeleted: true, archived: true });
    expect(git(repo, "log", "-1", "--format=%s").trim()).toBe("Add the parser");
    expect(git(repo, "rev-list", "--count", "HEAD").trim()).toBe("2");
    expect(existsSync(path.join(repo, "feature.txt"))).toBe(true);
    expect(existsSync(wt)).toBe(false);
    expect(branches(repo)).not.toContain("ac/parser");
    expect(events.map((e) => e.type)).toEqual(["merged", "worktree-removed", "status-changed"]);
    expect(threads.get(t.id)).toMatchObject({ status: "archived", worktreePath: null, branch: null });
    expect(threads.get(t.id).merged?.into).toBe("main");
  });

  it("keeps saying that merged work was merged, whatever is thrown away afterwards", async () => {
    const { repo, threads, t, wt } = await setup();
    writeFileSync(path.join(wt, "feature.txt"), "feature\n");
    await threads.merge(t.id, opts);
    await expect(threads.discard(t.id)).rejects.toThrow(/nothing left to discard/);
    expect(threads.get(t.id)).toMatchObject({ discarded: false, merged: { into: "main" } });

    // Merged, with its worktree kept: that can go, and the merge still stands.
    const kept = await threads.create({ name: "Kept", agent: "codex" });
    writeFileSync(path.join(kept.worktreePath!, "kept.txt"), "kept\n");
    await threads.merge(kept.id, { ...opts, removeWorktree: false, deleteBranch: false, archive: false });
    expect(await threads.discard(kept.id)).toMatchObject({ discarded: false, worktreePath: null, branch: null, merged: { into: "main" } });
    expect(existsSync(path.join(repo, "kept.txt"))).toBe(true);
  });

  it("protects ignored files in the destination from incoming tracked files", async () => {
    const { repo, threads, t, wt } = await setup();
    writeFileSync(path.join(repo, ".git/info/exclude"), "local.txt\n");
    writeFileSync(path.join(repo, "local.txt"), "local");
    writeFileSync(path.join(wt, "local.txt"), "incoming");
    git(wt, "add", "-f", "local.txt");
    git(wt, "commit", "-qm", "feature");
    const { result } = await threads.merge(t.id, opts);
    expect(result.ok).toBe(false);
    expect(readFileSync(path.join(repo, "local.txt"), "utf8")).toBe("local");
  });

  it("protects an ignored file that is in the way of an incoming folder", async () => {
    const { repo, threads, t, wt } = await setup();
    writeFileSync(path.join(repo, ".git/info/exclude"), "/local\n");
    writeFileSync(path.join(repo, "local"), "mine");
    mkdirSync(path.join(wt, "local", "deep"), { recursive: true });
    writeFileSync(path.join(wt, "local", "deep", "x.txt"), "incoming");
    git(wt, "add", "-f", "local/deep/x.txt");
    git(wt, "commit", "-qm", "feature");
    const { result } = await threads.merge(t.id, opts);
    expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/would overwrite: local\./) });
    expect(readFileSync(path.join(repo, "local"), "utf8")).toBe("mine");
  });

  it("merges a folder into the place of a file git tracks, and next to ignored files", async () => {
    const { repo, threads, t, wt } = await setup();
    writeFileSync(path.join(repo, ".git/info/exclude"), "node_modules/\n");
    mkdirSync(path.join(repo, "src", "node_modules"), { recursive: true });
    writeFileSync(path.join(repo, "src", "node_modules", "a.js"), "a");
    git(wt, "rm", "-q", "README.md");
    for (const dir of ["README.md", "src"]) {
      mkdirSync(path.join(wt, dir));
      writeFileSync(path.join(wt, dir, "new.txt"), "new");
    }
    const { result } = await threads.merge(t.id, opts);
    expect(result.ok).toBe(true);
    expect(existsSync(path.join(repo, "README.md", "new.txt"))).toBe(true);
    expect(existsSync(path.join(repo, "src", "node_modules", "a.js"))).toBe(true);
  });

  it("cleans up a copy with installed packages and build output, and names what it keeps one for", async () => {
    const { repo, threads, t, wt, gitc } = await setup();
    writeFileSync(path.join(repo, ".git/info/exclude"), "node_modules/\ndist/\n*.tsbuildinfo\n.env\n");
    const fill = (dir: string) => {
      for (const d of ["node_modules/a", "pkg/node_modules/b", "dist"]) {
        mkdirSync(path.join(dir, d), { recursive: true });
        writeFileSync(path.join(dir, d, "index.js"), "x");
      }
      writeFileSync(path.join(dir, "app.tsbuildinfo"), "{}");
    };
    fill(wt);
    writeFileSync(path.join(wt, "feature.txt"), "feature");
    expect((await threads.merge(t.id, opts)).result).toMatchObject({ ok: true, worktreeRemoved: true, branchDeleted: true });
    expect(existsSync(wt)).toBe(false);

    const other = await threads.create({ name: "Other", agent: "codex" });
    fill(other.worktreePath!);
    writeFileSync(path.join(other.worktreePath!, ".env"), "KEY=1");
    const kept = await threads.archive(other.id);
    expect(kept.keptReason).toMatch(/ignored files that may be yours: \.env\./);
    const candidates = () => cleanupCandidates(gitc, threads.list(), { now: new Date(), sizes: {}, exists });
    expect((await candidates()).map((c) => c.keptBecause)).toEqual(["it has ignored files that may be yours: .env"]);
    rmSync(path.join(other.worktreePath!, ".env"));
    expect((await candidates()).map((c) => c.keptBecause)).toEqual([null]);
    await threads.removeWorktree(other.id, "cleanup");
    expect(existsSync(other.worktreePath!)).toBe(false);
  });

  it("removes a copy with folder links in its packages, and not what they point to", async () => {
    const { repo, threads, t, wt } = await setup();
    writeFileSync(path.join(repo, ".git/info/exclude"), "node_modules/\n");
    const outside = tempDir("ac-outside-");
    writeFileSync(path.join(outside, "keep.txt"), "keep");
    const store = path.join(wt, "node_modules", ".pnpm", "a");
    mkdirSync(store, { recursive: true });
    writeFileSync(path.join(store, "index.js"), "x");
    // What pnpm makes on Windows.
    symlinkSync(store, path.join(wt, "node_modules", "a"), "junction");
    symlinkSync(outside, path.join(wt, "node_modules", "b"), "junction");
    writeFileSync(path.join(wt, "feature.txt"), "feature");
    expect((await threads.merge(t.id, opts)).result).toMatchObject({ ok: true, worktreeRemoved: true });
    expect(existsSync(wt)).toBe(false);
    expect(readFileSync(path.join(outside, "keep.txt"), "utf8")).toBe("keep");
  });

  it("keeps ignored files through archive, restore and cleanup", async () => {
    const { repo, threads, t, wt } = await setup();
    writeFileSync(path.join(repo, ".git/info/exclude"), "local.txt\n");
    const local = path.join(wt, "local.txt");
    writeFileSync(local, "local");
    expect((await threads.archive(t.id)).keptReason).toMatch(/ignored files/);
    await threads.restore(t.id);
    await expect(threads.removeWorktree(t.id, "cleanup")).rejects.toThrow(/ignored files/);
    writeFileSync(path.join(wt, "feature.txt"), "feature");
    const { result } = await threads.merge(t.id, opts);
    expect(result).toMatchObject({ ok: true, worktreeRemoved: false, branchDeleted: false });
    expect(threads.get(t.id).keptReason).toMatch(/ignored files/);
    expect(readFileSync(local, "utf8")).toBe("local");
  });

  it.each(["other", "--detach"])("refuses a task checkout on %s before committing", async (checkout) => {
    const { repo, threads, t, wt } = await setup();
    writeFileSync(path.join(wt, "a.txt"), "old");
    git(wt, "add", ".");
    git(wt, "commit", "-qm", "first");
    git(wt, "checkout", ...(checkout === "other" ? ["-b", checkout] : [checkout]));
    writeFileSync(path.join(wt, "a.txt"), "reviewed");
    const { result } = await threads.merge(t.id, opts);
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining(t.branch!) });
    expect(git(wt, "show", "HEAD:a.txt")).toBe("old");
    expect(existsSync(path.join(repo, "a.txt"))).toBe(false);
  });

  it("merges once when Merge is pressed twice", async () => {
    const { repo, threads, t, wt } = await setup();
    writeFileSync(path.join(wt, "feature.txt"), "feature\n");
    // Its own commit, so the squashed one on main is never the very same commit.
    git(wt, "add", ".");
    git(wt, "commit", "-qm", "By the thread");
    const keep = { ...opts, removeWorktree: false, deleteBranch: false, archive: false };
    const [first, second] = await Promise.all([threads.merge(t.id, keep), threads.merge(t.id, keep)]);
    expect(first.result.ok).toBe(true);
    expect(second.result).toMatchObject({ ok: false, message: "This task was already merged." });
    await expect(threads.queue(t.id, { text: "More", after: null, by: "coordinator" })).rejects.toThrow(/merged/);
    expect(git(repo, "rev-list", "--count", "HEAD").trim()).toBe("2");
    expect(git(repo, "status", "--short")).toBe("");
  });

  it("makes a merge commit and keeps the worktree when asked", async () => {
    const { repo, threads, t, wt } = await setup();
    writeFileSync(path.join(wt, "f.txt"), "f\n");
    git(wt, "add", ".");
    git(wt, "commit", "-qm", "f");
    const { result } = await threads.merge(t.id, { ...opts, strategy: "merge", removeWorktree: false, archive: false });
    expect(result).toMatchObject({ ok: true, worktreeRemoved: false, branchDeleted: false, archived: false });
    expect(git(repo, "log", "-1", "--format=%P").trim().split(" ")).toHaveLength(2);
    expect(threads.get(t.id).status).toBe("idle");
    expect(existsSync(wt)).toBe(true);
  });

  it("stops before touching main when the thread conflicts with it", async () => {
    const { repo, threads, t, wt } = await setup();
    writeFileSync(path.join(wt, "README.md"), "# thread\n");
    git(wt, "commit", "-qam", "thread readme");
    writeFileSync(path.join(repo, "README.md"), "# main\n");
    git(repo, "commit", "-qam", "main readme");
    const head = git(repo, "rev-parse", "HEAD").trim();

    const pre = await mergePreflight(new Git(), repo, threads.get(t.id));
    expect(pre.conflicts).toEqual(["README.md"]);
    const { result } = await threads.merge(t.id, opts);
    expect(result).toEqual({ ok: false, message: "Merge stopped: 1 conflict with main.", output: null, conflicts: ["README.md"] });
    expect(git(repo, "rev-parse", "HEAD").trim()).toBe(head);
    expect(git(repo, "status", "--porcelain").trim()).toBe("");
    expect(existsSync(wt)).toBe(true);
  });

  it("finds conflicts in uncommitted work before committing any of it", async () => {
    const { repo, threads, t, wt } = await setup();
    // The thread's edit is not committed; main changes the same line.
    writeFileSync(path.join(wt, "README.md"), "# thread\n");
    writeFileSync(path.join(wt, "new.txt"), "new\n");
    writeFileSync(path.join(repo, "README.md"), "# main\n");
    git(repo, "commit", "-qam", "main readme");
    const tip = git(wt, "rev-parse", "HEAD").trim();

    const pre = await mergePreflight(new Git(), repo, threads.get(t.id));
    expect(pre.conflicts).toEqual(["README.md"]);
    const { result } = await threads.merge(t.id, opts);
    expect(result).toMatchObject({ ok: false, conflicts: ["README.md"] });
    // Nothing was committed: the branch is where it was and the edits are still loose.
    expect(git(wt, "rev-parse", "HEAD").trim()).toBe(tip);
    expect(git(wt, "status", "--porcelain").split("\n").filter(Boolean).sort()).toEqual([" M README.md", "?? new.txt"]);
    expect(git(wt, "diff", "--cached", "--name-only").trim()).toBe("");
  });

  /** The thread and main both changed README.md, and main deleted a file the thread changed. */
  async function conflicted() {
    const s = await setup();
    writeFileSync(path.join(s.repo, "gone.txt"), "old\n");
    git(s.repo, "add", ".");
    git(s.repo, "commit", "-qm", "gone");
    git(s.wt, "merge", "-q", "main");
    writeFileSync(path.join(s.wt, "README.md"), "# thread\n");
    writeFileSync(path.join(s.wt, "gone.txt"), "new\n");
    writeFileSync(path.join(s.repo, "README.md"), "# main\n");
    writeFileSync(path.join(s.repo, "other.txt"), "main\n");
    git(s.repo, "rm", "-q", "gone.txt");
    git(s.repo, "add", ".");
    git(s.repo, "commit", "-qm", "main moves on");
    return s;
  }

  it.each(["squash", "merge"] as const)("brings main into the thread for the agent to resolve, and merges only once it did (%s)", async (strategy) => {
    const { repo, threads, t, wt, gitc } = await conflicted();
    const head = git(repo, "rev-parse", "HEAD").trim();
    expect((await threads.bringBase(t.id)).sort()).toEqual(["README.md", "gone.txt"]);
    expect(readFileSync(path.join(wt, "README.md"), "utf8")).toMatch(/^<<<<<<< [^]*# thread[^]*# main[^]*^>>>>>>> /m);
    expect(readFileSync(path.join(wt, "other.txt"), "utf8")).toMatch(/main/);
    // Nothing is left for git to do, so an agent that may not write to .git can finish it.
    expect(git(wt, "status", "--porcelain").trim()).toBe("");
    expect(git(repo, "rev-parse", "HEAD").trim()).toBe(head);

    // Not resolved, or in part: no merge. Asking again names what is left.
    // One without markers counts until the agent has finished a turn, even one that leaves it as it is.
    const both = await threads.merge(t.id, { ...opts, strategy });
    expect(both.result).toMatchObject({ ok: false, message: "Merge stopped: 2 conflicts with main." });
    await threads.record(t.id, [{ type: "turn-complete", payload: { turnId: "1", status: "interrupted", error: null } }]);
    expect((await threads.bringBase(t.id)).sort()).toEqual(["README.md", "gone.txt"]);
    await threads.record(t.id, [{ type: "turn-complete", payload: { turnId: "2", status: "completed", error: null } }]);
    const stopped = { ok: false, message: "Merge stopped: 1 conflict with main.", conflicts: ["README.md"] };
    expect((await threads.merge(t.id, { ...opts, strategy })).result).toMatchObject(stopped);
    writeFileSync(path.join(wt, "README.md"), "# both\n=======\n>>>>>>> main\n");
    expect((await threads.merge(t.id, { ...opts, strategy })).result).toMatchObject(stopped);
    expect(await threads.bringBase(t.id)).toEqual(["README.md"]);

    // A heading may be underlined like the middle of a conflict.
    writeFileSync(path.join(wt, "README.md"), "Both\n=======\n");
    rmSync(path.join(wt, "gone.txt"));
    const diff = await threadDiff(gitc, repo, threads.get(t.id));
    expect(diff!.files.map((f) => f.path)).toEqual(["README.md"]);
    expect((await threads.merge(t.id, { ...opts, strategy })).result).toMatchObject({ ok: true, worktreeRemoved: true });
    expect(readFileSync(path.join(repo, "README.md"), "utf8").replace(/\r/g, "")).toBe("Both\n=======\n");
    expect(existsSync(path.join(repo, "gone.txt"))).toBe(false);
    // The markers are in no commit that main has now.
    expect(git(repo, "log", "--format=%s")).not.toContain("conflicts to resolve");
    expect(git(repo, "log", "-G", "^<<<<<<< ", "-m", "--format=%s").trim()).toBe("");
  });

  it("brings main in without a question when there is no conflict, and leaves the copy as it was when git cannot", async () => {
    const { repo, threads, t, wt } = await setup();
    writeFileSync(path.join(wt, "new.txt"), "thread\n");
    writeFileSync(path.join(repo, "other.txt"), "main\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "other");
    expect(await threads.bringBase(t.id)).toEqual([]);
    expect(await threads.bringBase(t.id)).toEqual([]);
    expect(existsSync(path.join(wt, "other.txt"))).toBe(true);
    expect(git(wt, "log", "-1", "--format=%s").trim()).toBe(`Merge main into ${t.branch}`);

    // An ignored file of the user's would be overwritten.
    writeFileSync(path.join(repo, ".git/info/exclude"), "local.txt\n");
    writeFileSync(path.join(wt, "local.txt"), "mine\n");
    writeFileSync(path.join(repo, "local.txt"), "main\n");
    git(repo, "add", "-f", "local.txt");
    git(repo, "commit", "-qm", "local");
    await expect(threads.bringBase(t.id)).rejects.toThrow(/main could not be brought into the task: .*ignores.*local\.txt/s);
    expect(readFileSync(path.join(wt, "local.txt"), "utf8")).toBe("mine\n");
    expect(git(wt, "status", "--porcelain").trim()).toBe("");
  });

  it("says that the base branch is gone", async () => {
    const { repo, threads, t, wt } = await setup();
    writeFileSync(path.join(wt, "new.txt"), "thread\n");
    git(repo, "branch", "-m", "main", "trunk");
    expect((await threads.preflight(t.id)).blocking).not.toBeNull();
    expect((await threads.merge(t.id, opts)).result).toMatchObject({ ok: false, message: expect.stringContaining("main") });
  });

  it("names untracked files in the main folder that the merge would overwrite", async () => {
    const { repo, threads, t, wt } = await setup();
    mkdirSync(path.join(wt, "config"));
    writeFileSync(path.join(wt, "config", "local.json"), "{}\n");
    writeFileSync(path.join(wt, "kept.txt"), "thread\n");
    git(wt, "add", ".");
    git(wt, "commit", "-qm", "config");
    // Not committed yet either: found from the worktree too.
    writeFileSync(path.join(wt, "notes draft.md"), "thread\n");
    mkdirSync(path.join(repo, "config"));
    writeFileSync(path.join(repo, "config", "local.json"), "mine\n");
    writeFileSync(path.join(repo, "notes draft.md"), "mine\n");

    const pre = await mergePreflight(new Git(), repo, threads.get(t.id));
    const check = pre.checks.find((c) => c.label === "No untracked files in the way");
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain("config/local.json");
    expect(check?.detail).toContain("notes draft.md");
    expect(check?.detail).not.toContain("kept.txt");
    const { result } = await threads.merge(t.id, opts);
    expect(result.ok).toBe(false);
    expect(readFileSync(path.join(repo, "config", "local.json"), "utf8")).toBe("mine\n");
    // Nothing was committed on the thread either.
    expect(git(wt, "status", "--porcelain")).toContain("notes draft.md");
  });

  it("refuses when main has uncommitted changes or is not checked out", async () => {
    const { repo, threads, t, wt } = await setup();
    writeFileSync(path.join(wt, "x.txt"), "x\n");
    writeFileSync(path.join(repo, "README.md"), "# edited, not committed\n");
    let r = await threads.merge(t.id, opts);
    expect(r.result).toMatchObject({ ok: false });
    expect(r.result.ok ? "" : r.result.message).toMatch(/1 file changed in the main folder/);
    git(repo, "checkout", "--", "README.md");
    git(repo, "checkout", "-q", "-b", "elsewhere");
    r = await threads.merge(t.id, opts);
    expect(r.result.ok ? "" : r.result.message).toMatch(/No folder has main checked out/);
  });

  it("says what a commit hook printed when it refuses, on the thread's side and on main's, and leaves main as it was", async () => {
    const { repo, threads, t, wt } = await setup();
    writeFileSync(path.join(wt, "x.txt"), "x\n");
    const hook = path.join(repo, ".git", "hooks", "pre-commit");
    mkdirSync(path.dirname(hook), { recursive: true });
    const refuse = (when: string) => writeFileSync(hook, `#!/bin/sh\n${when} || exit 0\necho 'src/a.ts:1 no-var'\necho '1 problem' >&2\nexit 1\n`, { mode: 0o755 });
    refuse("true");
    const onThread = (await threads.merge(t.id, opts)).result;
    expect(onThread).toEqual({ ok: false, message: "The task's changes could not be committed.", output: "src/a.ts:1 no-var\n1 problem", conflicts: [] });
    refuse('[ "$(git branch --show-current)" = main ]');
    const onMain = (await threads.merge(t.id, opts)).result;
    expect(onMain).toEqual({ ok: false, message: "The merge could not be committed.", output: "src/a.ts:1 no-var\n1 problem", conflicts: [] });
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(git(repo, "rev-list", "--count", "HEAD").trim()).toBe("1");
    // Once the hook lets it, the same thread merges.
    refuse("false");
    expect((await threads.merge(t.id, opts)).result.ok).toBe(true);
  });

  it("asks for a name and an email when git has none, which is not for the agent to fix", async () => {
    const { repo, threads, t, wt } = await setup();
    writeFileSync(path.join(wt, "x.txt"), "x\n");
    git(repo, "config", "--unset", "user.email");
    // Git makes no email up from the machine's name, and takes none from this machine's own settings.
    git(repo, "config", "user.useConfigOnly", "true");
    for (const name of ["GIT_AUTHOR_EMAIL", "GIT_COMMITTER_EMAIL", "EMAIL"]) vi.stubEnv(name, undefined);
    // An empty file: git on Windows cannot read Node's name for the null device.
    const none = path.join(tempDir(), "gitconfig");
    writeFileSync(none, "");
    vi.stubEnv("GIT_CONFIG_GLOBAL", none);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    const { result } = await threads.merge(t.id, opts).finally(() => vi.unstubAllEnvs());
    expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/^Git needs your name and email/), output: null });
  });

  it("refuses when there is nothing to merge", async () => {
    const { threads, t } = await setup();
    const { result } = await threads.merge(t.id, opts);
    expect(result.ok ? "" : result.message).toMatch(/no changes/);
  });
});

describe("cleanup", () => {
  it("removes a merged thread's worktree and its branch, but keeps the thread", async () => {
    const { repo, threads, t, wt } = await setup();
    writeFileSync(path.join(wt, "f.txt"), "f\n");
    await threads.merge(t.id, { ...opts, removeWorktree: false, archive: false });
    const after = await threads.removeWorktree(t.id, "cleanup");
    expect(after.thread).toMatchObject({ status: "idle", worktreePath: null, branch: null });
    expect(branches(repo)).not.toContain("ac/parser");
  });

  it("keeps a worktree with changes, and lists it as kept", async () => {
    const { repo, threads, t, wt } = await setup();
    writeFileSync(path.join(wt, "wip.txt"), "wip\n");
    await expect(threads.removeWorktree(t.id, "cleanup")).rejects.toThrow(/1 uncommitted file/);
    const later = new Date(Date.now() + 10 * 24 * 3600 * 1000);
    const list = await cleanupCandidates(new Git(), threads.list(), { now: later, sizes: { [t.id]: 42 }, exists });
    expect(list).toEqual([{ threadId: t.id, name: "Parser", bytes: 42, reason: "Idle 10 days", keptBecause: "1 uncommitted file" }]);
    expect(existsSync(path.join(repo, "README.md"))).toBe(true);
  });

  it("brings the worktree back from the branch when the thread is used again", async () => {
    const { threads, t, wt } = await setup();
    writeFileSync(path.join(wt, "own.txt"), "own\n");
    git(wt, "add", "-A");
    git(wt, "commit", "-m", "own");
    await threads.removeWorktree(t.id, "cleanup");
    expect(threads.get(t.id).worktreePath).toBeNull();
    const { thread } = await threads.prepare(t.id);
    expect(existsSync(path.join(thread.worktreePath!, "own.txt"))).toBe(true);
  });

  it("starts over from the base branch when there was nothing in the worktree", async () => {
    const { repo, threads, t } = await setup();
    await threads.removeWorktree(t.id, "unchanged");
    expect(threads.get(t.id)).toMatchObject({ worktreePath: null, branch: null });
    expect(branches(repo)).not.toContain("ac/parser");
    writeFileSync(path.join(repo, "newer.txt"), "x\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-m", "newer");
    const { cwd } = await threads.prepare(t.id);
    expect(existsSync(path.join(cwd, "newer.txt"))).toBe(true);
  });

  it("drops only the copies nobody chose and nothing changed in", () => {
    const now = new Date("2026-12-20T12:00:00Z");
    const base = { id: "a", place: "auto", worktreePath: "/w", status: "idle", queued: null, note: null, said: "Done", updatedAt: "2026-12-20T10:00:00Z" };
    const drops = (over: object, changes = null as never) => unneededCopies([{ ...base, ...over } as never], () => changes, now).length === 1;
    expect(drops({})).toBe(true);
    expect(drops({ place: "worktree" })).toBe(false);
    expect(drops({ updatedAt: "2026-12-20T11:30:00Z" })).toBe(false);
    expect(drops({ status: "running" })).toBe(false);
    expect(drops({ note: "Codex stopped" })).toBe(false);
    expect(drops({}, { files: 1, added: 1, removed: 0 } as never)).toBe(false);
  });

  it("only offers threads that are merged, archived or idle long enough", () => {
    const now = new Date("2026-12-20T00:00:00Z");
    const base = { updatedAt: "2026-12-18T00:00:00Z", status: "idle", merged: null } as const;
    expect(whyRemovable({ ...base } as never, now)).toBeNull();
    expect(whyRemovable({ ...base, updatedAt: "2026-12-01T00:00:00Z" } as never, now)).toBe("Idle 19 days");
    expect(whyRemovable({ ...base, status: "archived" } as never, now)).toBe("Archived, branch kept");
    expect(whyRemovable({ ...base, merged: { at: "2026-12-17T00:00:00Z" } } as never, now)).toBe("Merged 3 days ago");
  });

  it("measures a folder without following links", async () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, "a.bin"), Buffer.alloc(1000));
    mkdirSync(path.join(dir, "sub"));
    writeFileSync(path.join(dir, "sub", "b.bin"), Buffer.alloc(500));
    expect(await folderSize(dir)).toBe(1500);
  });
});

describe("after a restart", () => {
  it("settles a turn that was running when VS Code closed", async () => {
    const { repo, root, threads, t } = await setup();
    await threads.record(t.id, [{ type: "turn-started", payload: { turnId: "u1" } }]);
    expect(threads.get(t.id).status).toBe("running");
    const reopened = await openWorkspace({ root, mode: "extension", name: "demo", repoRoot: repo });
    expect(reopened.threads!.get(t.id)).toMatchObject({ status: "idle", note: null });
    const { records } = await reopened.threads!.events(t.id);
    expect(records.at(-1)).toMatchObject({ type: "turn-complete", payload: { status: "interrupted" } });
  });
});
