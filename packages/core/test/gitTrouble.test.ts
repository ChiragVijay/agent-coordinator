import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { Git, openWorkspace, threadDiff } from "../src/node/index";
import { branches, git, tempDir, tempRepo } from "./helpers";

async function setup(gitc = new Git()) {
  const repo = tempRepo();
  const ws = await openWorkspace({ root: tempDir("ac-store-"), mode: "extension", name: "demo", repoRoot: repo, git: gitc });
  const threads = ws.threads!;
  const t = await threads.create({ name: "Parser", agent: "codex" });
  return { repo, threads, t, wt: t.worktreePath!, gitc };
}

const opts = { strategy: "squash" as const, message: "Add the parser", removeWorktree: true, deleteBranch: true, archive: true };
const commit = (dir: string, file: string, text: string) => {
  writeFileSync(path.join(dir, file), text);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", `edit ${file}`);
};
const answered = { type: "turn-complete", payload: { turnId: "1", status: "completed", error: null } } as const;

describe("conflict markers", () => {
  it("never reach a commit through a merge that was left unfinished in the copy", async () => {
    const { repo, threads, t, wt } = await setup();
    commit(wt, "README.md", "# thread\n");
    commit(repo, "README.md", "# main\n");
    expect((await new Git().exec(wt, ["merge", "main"])).code).toBe(1);
    const tip = git(wt, "rev-parse", "HEAD");
    // As the user left it in a terminal, and as it is once everything is staged.
    for (const add of [false, true]) {
      if (add) git(wt, "add", "-A");
      await expect(threads.bringBase(t.id)).rejects.toThrow(/merge that is not finished/);
      expect((await threads.merge(t.id, opts)).result).toMatchObject({ ok: false, message: expect.stringMatching(/merge that is not finished/) });
      expect(git(wt, "rev-parse", "HEAD")).toBe(tip);
    }
    git(wt, "merge", "--abort");
    expect(await threads.bringBase(t.id)).toEqual(["README.md"]);
  });

  it("are found in files that git is told not to diff, such as lock files", async () => {
    const { repo, threads, t, wt } = await setup();
    commit(repo, ".gitattributes", "lock.yaml -diff\n");
    commit(repo, "lock.yaml", "one\n");
    git(wt, "merge", "-q", "main");
    commit(wt, "lock.yaml", "thread\n");
    commit(repo, "lock.yaml", "main\n");
    expect(await threads.bringBase(t.id)).toEqual(["lock.yaml"]);
    await threads.record(t.id, [answered]);
    expect((await threads.merge(t.id, opts)).result).toMatchObject({ ok: false, conflicts: ["lock.yaml"] });
    writeFileSync(path.join(wt, "lock.yaml"), "both\n");
    expect((await threads.merge(t.id, opts)).result).toMatchObject({ ok: true });
  });

  it("may be in a file that is about them", async () => {
    const { repo, threads, t, wt } = await setup();
    const example = "\n<<<<<<< yours\na\n=======\nb\n>>>>>>> theirs\n";
    commit(repo, "guide.md", "one\n");
    git(wt, "merge", "-q", "main");
    commit(wt, "guide.md", `thread\n${example}`);
    commit(repo, "guide.md", "main\n");
    expect(await threads.bringBase(t.id)).toEqual(["guide.md"]);
    await threads.record(t.id, [answered]);
    expect((await threads.merge(t.id, opts)).result).toMatchObject({ ok: false, conflicts: ["guide.md"] });
    writeFileSync(path.join(wt, "guide.md"), `both\n${example}`);
    expect((await threads.merge(t.id, opts)).result).toMatchObject({ ok: true });
    expect(readFileSync(path.join(repo, "guide.md"), "utf8").replace(/\r/g, "")).toBe(`both\n${example}`);
  });
});

describe("the user's own git settings", () => {
  it.each(["false", "only"])("squash with merge.ff=%s", async (ff) => {
    const { repo, threads, t, wt } = await setup();
    git(repo, "config", "merge.ff", ff);
    commit(repo, "other.txt", "main\n");
    writeFileSync(path.join(wt, "feature.txt"), "feature\n");
    expect((await threads.merge(t.id, opts)).result).toMatchObject({ ok: true });
  });

  it.each(["diff.mnemonicPrefix", "diff.noprefix"])("read a diff with %s", async (setting) => {
    const { repo, threads, t, wt, gitc } = await setup();
    git(repo, "config", setting, "true");
    writeFileSync(path.join(wt, "README.md"), "# new\n");
    const diff = await threadDiff(gitc, repo, threads.get(t.id));
    expect(diff!.files.map((f) => [f.path, f.oldPath, f.kind])).toEqual([["README.md", null, "update"]]);
  });
});

describe("a repository inside the copy", () => {
  it.each([false, true])("is named instead of merged as an empty link (with a commit: %s)", async (withCommit) => {
    const { repo, threads, t, wt, gitc } = await setup();
    const app = path.join(wt, "app");
    mkdirSync(app);
    git(app, "init", "-q");
    writeFileSync(path.join(app, "a.txt"), "a\n");
    if (withCommit) git(app, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "x");
    expect((await threadDiff(gitc, repo, threads.get(t.id)))!.files.map((f) => f.path)).toEqual(["app/"]);
    expect((await threads.merge(t.id, opts)).result).toMatchObject({ ok: false, message: expect.stringContaining("repository of its own in app/") });
    await expect(threads.bringBase(t.id)).rejects.toThrow(/repository of its own in app\//);

    rmSync(path.join(app, ".git"), { recursive: true, force: true, maxRetries: 5 });
    expect((await threads.merge(t.id, opts)).result).toMatchObject({ ok: true });
    expect(existsSync(path.join(repo, "app", "a.txt"))).toBe(true);
  });
});

/** Removes worktrees as git does when a program has a file in one open: it forgets the worktree, leaves some files and fails. */
class HalfRemoves extends Git {
  override async exec(cwd: string, args: readonly string[], env?: Record<string, string>) {
    const r = await super.exec(cwd, args, env);
    if (args[0] !== "worktree" || args[1] !== "remove" || r.code !== 0) return r;
    const dir = args.at(-1)!;
    mkdirSync(path.join(dir, "src"), { recursive: true });
    writeFileSync(path.join(dir, "src", "open.txt"), "x");
    return { code: 255, stdout: "", stderr: `error: failed to delete '${dir}'` };
  }
}

describe("a copy that git cannot delete all of", () => {
  it("is deleted after a merge, a discard and a cleanup", async () => {
    const { repo, threads, t, wt } = await setup(new HalfRemoves());
    writeFileSync(path.join(wt, "feature.txt"), "feature\n");
    expect((await threads.merge(t.id, opts)).result).toMatchObject({ ok: true, worktreeRemoved: true, branchDeleted: true });
    expect(existsSync(wt)).toBe(false);
    expect(threads.get(t.id)).toMatchObject({ worktreePath: null, keptReason: null });

    for (const drop of [(id: string) => threads.discard(id), (id: string) => threads.removeWorktree(id, "cleanup")]) {
      const next = await threads.create({ name: "Next", agent: "codex" });
      await drop(next.id);
      expect(existsSync(next.worktreePath!)).toBe(false);
      expect(threads.get(next.id).worktreePath).toBeNull();
    }
    expect(git(repo, "worktree", "list").trim().split("\n")).toHaveLength(1);
  });

  it("is not worked in once git has let go of it, as an earlier version left it", async () => {
    const { repo, threads, t, wt } = await setup();
    commit(wt, "mine.txt", "mine\n");
    git(repo, "worktree", "remove", "--force", wt);
    mkdirSync(wt);
    writeFileSync(path.join(wt, "left.txt"), "x");
    const { cwd } = await threads.prepare(t.id);
    expect(cwd).toBe(`${wt}-2`);
    expect(existsSync(path.join(cwd, "mine.txt"))).toBe(true);
    await threads.discard(t.id);
    expect(threads.get(t.id)).toMatchObject({ discarded: true, worktreePath: null, branch: null });
  });

  // Only Windows keeps a folder that a program is working in.
  it.runIf(process.platform === "win32")("is named for the user when a program holds on to it", async () => {
    const { threads, t, wt } = await setup();
    writeFileSync(path.join(wt, "feature.txt"), "feature\n");
    const holder: ChildProcess = spawn(process.execPath, ["-e", "console.log('in'); setInterval(() => {}, 1000)"], { cwd: wt, stdio: ["ignore", "pipe", "ignore"] });
    await new Promise((r) => holder.stdout!.once("data", r));
    try {
      expect((await threads.merge(t.id, opts)).result).toMatchObject({ ok: true, worktreeRemoved: true });
      expect(threads.get(t.id)).toMatchObject({ worktreePath: null, keptReason: expect.stringContaining(wt) });
    } finally {
      holder.kill();
      await new Promise((r) => holder.once("exit", r));
    }
  });
});

describe("a copy that git cannot finish making", () => {
  it("leaves nothing in the way of the next try", async () => {
    const { repo, threads, t } = await setup();
    commit(t.worktreePath!, "mine.txt", "mine\n");
    await threads.archive(t.id);
    const hook = path.join(repo, ".git", "hooks", "post-checkout");
    mkdirSync(path.dirname(hook), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\nexit 2\n");
    chmodSync(hook, 0o755);
    const queued = await threads.create({ name: "Later", agent: "codex", queued: { text: "go", by: "user", after: null } });
    await expect(threads.prepare(queued.id)).rejects.toThrow(/Could not create the worktree/);
    await expect(threads.restore(t.id)).rejects.toThrow(/Could not recreate the worktree/);
    expect(branches(repo).sort()).toEqual(["ac/parser", "main"]);
    expect(git(repo, "worktree", "list").trim().split("\n")).toHaveLength(1);

    rmSync(hook);
    expect((await threads.prepare(queued.id)).thread.branch).toBe("ac/later");
    expect((await threads.restore(t.id)).worktreePath).toBe(t.worktreePath);
    expect(existsSync(path.join(t.worktreePath!, "mine.txt"))).toBe(true);
  });
});
