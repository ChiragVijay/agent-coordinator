import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { NO_SETUP, type Setup } from "../src/index";
import { CLOSING, Git, openWorkspace, processAlive, readSetup, saveSetup, suggestSetup } from "../src/node/index";
import { git, tempDir, tempRepo } from "./helpers";

const SECRET = "TOKEN=hunter2-hunter2\n";
const canLink = process.platform !== "win32";

/** A project whose git ignores `.env` files, with one in its main folder. */
async function project(setup: Partial<Setup>, files: Record<string, string> = {}) {
  const repo = tempRepo();
  for (const [name, text] of Object.entries({ ".gitignore": ".env*\n!.env.example\nnode_modules\nout.txt\n", ...files })) {
    mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    writeFileSync(path.join(repo, name), text);
  }
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "files");
  writeFileSync(path.join(repo, ".env"), SECRET, { mode: 0o600 });
  const chosen: Setup = { ...NO_SETUP, ...setup };
  const root = tempDir("ac-store-");
  const threads = (await openWorkspace({ root, mode: "extension", name: "demo", repoRoot: repo, setup: async () => chosen })).threads!;
  return { repo, root, threads, chosen };
}

type Threads = Awaited<ReturnType<typeof project>>["threads"];

async function run(threads: Threads, id: string, how: "auto" | "confirmed" | "skip" = "auto", stop = new AbortController()) {
  let output = "";
  const { thread } = await threads.setUp(id, { how, signal: stop.signal, output: (text) => void (output += text) });
  return { thread, output };
}

describe("setting up a new copy", () => {
  it("leaves a project alone that has nothing set", async () => {
    const { threads } = await project({});
    expect((await threads.create({ name: "Plain", agent: "codex" })).setup).toBeNull();
  });

  it("copies the files and runs the command in the copy, and keeps its output out of the log", async () => {
    const { root, threads } = await project(
      { command: "node install.js", files: [".env"] },
      { "install.js": "const fs = require('fs'); console.log(fs.readFileSync('.env', 'utf8')); fs.writeFileSync('out.txt', process.cwd())" },
    );
    const t = await threads.create({ name: "Ready", agent: "codex" });
    expect(t.setup).toBe("due");
    const { thread, output } = await run(threads, t.id);
    expect(thread).toMatchObject({ setup: null, note: null });
    expect(output).toMatch(/Copied \.env\.\n> node install\.js\nTOKEN=hunter2-hunter2\s+Setup is done\.\n$/);
    expect(readFileSync(path.join(t.worktreePath!, ".env"), "utf8")).toBe(SECRET);
    if (canLink) expect(statSync(path.join(t.worktreePath!, ".env")).mode & 0o777).toBe(0o600);
    expect(existsSync(path.join(t.worktreePath!, "out.txt"))).toBe(true);
    expect(readFileSync(path.join(root, "threads", `${t.id}.jsonl`), "utf8")).not.toContain("hunter2");
  });

  it("says why it failed, and goes on when it is tried again or skipped", async () => {
    const { repo, threads } = await project({ command: "node install.js", files: [".env"] }, { "install.js": "process.exit(require('fs').existsSync('.env.ok') ? 0 : 3)" });
    const t = await threads.create({ name: "Fails", agent: "codex" });
    expect((await run(threads, t.id)).thread).toMatchObject({ setup: "failed", note: "The setup command failed (exit 3)." });
    writeFileSync(path.join(t.worktreePath!, ".env.ok"), "");
    // The copy from the first try is left as it is.
    writeFileSync(path.join(repo, ".env"), "TOKEN=other\n");
    const again = await run(threads, t.id, "confirmed");
    expect(again.thread).toMatchObject({ setup: null, note: null });
    expect(again.output).toContain(".env is there already.");

    const other = await threads.create({ name: "Skipped", agent: "codex" });
    await run(threads, other.id);
    expect((await run(threads, other.id, "skip")).thread).toMatchObject({ setup: null, note: null });
  });

  it("asks before it runs in a copy with commits of the task's own", async () => {
    const { threads } = await project({ command: "node install.js" }, { "install.js": "" });
    const t = await threads.create({ name: "Changed", agent: "codex" });
    await run(threads, t.id);
    writeFileSync(path.join(t.worktreePath!, "install.js"), "require('fs').writeFileSync('out.txt', '')");
    git(t.worktreePath!, "commit", "-qam", "theirs");
    await threads.archive(t.id);
    const back = await threads.restore(t.id);
    expect(back.setup).toBe("due");
    const { thread } = await run(threads, t.id);
    expect(thread.setup).toBe("asks");
    expect(thread.note).toMatch(/commits of its own/);
    expect(existsSync(path.join(back.worktreePath!, "out.txt"))).toBe(false);
    expect((await run(threads, t.id, "confirmed")).thread.setup).toBeNull();
    expect(existsSync(path.join(back.worktreePath!, "out.txt"))).toBe(true);
  });

  it("keeps an error as a failure, and makes no copy when it cannot tell whether to set it up", async () => {
    const repo = tempRepo();
    let broken = true;
    const read = async () => {
      if (broken) throw new Error("EBUSY: locked");
      return { command: "echo hi", files: [] };
    };
    const threads = (await openWorkspace({ root: tempDir("ac-store-"), mode: "extension", name: "demo", repoRoot: repo, setup: read })).threads!;
    const t = await threads.create({ name: "Locked", agent: "codex", queued: { text: "go", by: "user", after: null } });
    await expect(threads.prepare(t.id)).rejects.toThrow("EBUSY");
    expect(git(repo, "branch", "--list", "ac/*").trim()).toBe("");
    broken = false;
    expect((await threads.prepare(t.id)).thread.setup).toBe("due");
    broken = true;
    expect((await run(threads, t.id)).thread).toMatchObject({ setup: "failed", note: expect.stringContaining("EBUSY") });
  });

  it("stops the command with everything it started", async () => {
    const { threads } = await project(
      { command: "node parent.js" },
      {
        "parent.js": "const c = require('child_process').spawn(process.execPath, ['child.js'], { stdio: 'inherit' }); c.on('spawn', () => console.log(`pid ${c.pid}.`)); setInterval(() => {}, 1000)",
        "child.js": "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)",
      },
    );
    const t = await threads.create({ name: "Stopped", agent: "codex" });
    for (const reason of [undefined, CLOSING]) {
      const stop = new AbortController();
      let output = "";
      const over = threads.setUp(t.id, { how: "confirmed", signal: stop.signal, output: (text) => void (output += text) });
      await expect.poll(() => output, { timeout: 10_000 }).toMatch(/pid \d+\./);
      stop.abort(reason);
      const { thread } = await over;
      // Closing the window says nothing, so what stood there still does.
      expect(thread).toMatchObject({ setup: "failed", note: "Setup was stopped." });
      await expect.poll(() => processAlive(Number(/pid (\d+)/.exec(output)![1])), { timeout: 10_000 }).toBe(false);
    }
    const due = await threads.create({ name: "Closed", agent: "codex" });
    const stop = new AbortController();
    stop.abort(CLOSING);
    expect((await run(threads, due.id, "auto", stop)).thread.setup).toBe("due");
  });

  it("does not wait for what the command leaves running", async () => {
    const { threads } = await project(
      { command: "node start.js" },
      { "start.js": "require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], { stdio: 'inherit', detached: true, cwd: require('os').tmpdir() }).unref()" },
    );
    const t = await threads.create({ name: "Server", agent: "codex" });
    const began = Date.now();
    expect((await run(threads, t.id)).thread.setup).toBeNull();
    expect(Date.now() - began).toBeLessThan(6000);
  });
});

describe("copied files", () => {
  it("never replace a file the branch has, and never become part of a merge", async () => {
    const { repo, threads, chosen } = await project({ files: [".env.shared", "notes.txt"] });
    writeFileSync(path.join(repo, ".env.shared"), "tracked\n");
    git(repo, "add", "-f", ".env.shared");
    git(repo, "commit", "-qm", "shared");
    writeFileSync(path.join(repo, ".env.shared"), "changed here\n");
    writeFileSync(path.join(repo, "notes.txt"), "mine\n");
    const t = await threads.create({ name: "Tracked", agent: "codex" });
    const { thread } = await run(threads, t.id);
    expect(readFileSync(path.join(t.worktreePath!, ".env.shared"), "utf8").trim()).toBe("tracked");
    expect(thread).toMatchObject({ setup: "failed", note: expect.stringMatching(/does not ignore notes\.txt/) });
    expect(existsSync(path.join(t.worktreePath!, "notes.txt"))).toBe(false);
    chosen.files = [".env.gone"];
    expect(await run(threads, t.id)).toMatchObject({ thread: { setup: null }, output: expect.stringContaining("so it was not copied") });
  });

  it.runIf(canLink)("do not follow links out of the project or out of the copy", async () => {
    const outside = tempDir("ac-outside-");
    writeFileSync(path.join(outside, "secret"), SECRET);
    const { repo, threads, chosen } = await project({ files: [".env.link"] });
    symlinkSync(path.join(outside, "secret"), path.join(repo, ".env.link"));
    symlinkSync(outside, path.join(repo, "config"));
    git(repo, "add", "config");
    git(repo, "commit", "-qm", "a link");
    const t = await threads.create({ name: "Links", agent: "codex" });
    expect((await run(threads, t.id)).thread.note).toMatch(/link to outside this project/);
    // In the main folder it is a real folder by now; on the branch it still leads away.
    git(repo, "rm", "-q", "--cached", "config");
    rmSync(path.join(repo, "config"));
    mkdirSync(path.join(repo, "config"));
    writeFileSync(path.join(repo, "config", ".env"), SECRET);
    chosen.files = ["config/.env"];
    expect((await run(threads, t.id)).thread.note).toMatch(/outside the task's copy/);
    expect(existsSync(path.join(outside, ".env"))).toBe(false);
    for (const file of ["../x", "/etc/passwd", ".git/config"]) {
      chosen.files = [file];
      expect((await run(threads, t.id)).thread.note).toMatch(/not a file in this project/);
    }
  });

  it("do not keep a copy on disk until they are changed there", async () => {
    const { repo, threads } = await project({ files: [".env", "packages/api/.env"] }, { "packages/readme": "" });
    mkdirSync(path.join(repo, "packages", "api"));
    writeFileSync(path.join(repo, "packages", "api", ".env"), SECRET);
    const [same, edited, more] = await Promise.all(["Same", "Edited", "More"].map((name) => threads.create({ name, agent: "codex" })));
    for (const t of [same, edited, more]) await run(threads, t!.id);
    // A change to the original afterwards does not make the copy the user's work.
    writeFileSync(path.join(repo, ".env"), "TOKEN=new\n");
    expect((await threads.archive(same!.id)).worktreePath).toBeNull();

    writeFileSync(path.join(edited!.worktreePath!, "packages", "api", ".env"), "TOKEN=mine\n");
    const kept = await threads.archive(edited!.id);
    expect(kept.worktreePath).not.toBeNull();
    expect(kept.keptReason).toMatch(/packages\/api/);

    writeFileSync(path.join(more!.worktreePath!, ".env.local"), "A=1\n");
    expect((await threads.archive(more!.id)).keptReason).toMatch(/\.env\.local/);
  });
});

describe("the choice of setup", () => {
  it("is kept once it has been checked, one part at a time", async () => {
    const { repo } = await project({});
    const file = path.join(tempDir(), "setup", "x.json");
    const g = new Git();
    expect(await readSetup(file)).toEqual(NO_SETUP);
    await saveSetup(file, { command: "pnpm install" }, g, repo);
    await saveSetup(file, { files: ["./.env", ".env"] }, g, repo);
    expect(await readSetup(file)).toEqual({ command: "pnpm install", files: [".env"] });
    await expect(saveSetup(file, { files: [".env.locl"] }, g, repo)).rejects.toThrow("There is no .env.locl in this project.");
    await expect(saveSetup(file, { files: ["README.md"] }, g, repo)).rejects.toThrow(/does not ignore README\.md/);
    await expect(saveSetup(file, { files: ["../x"] }, g, repo)).rejects.toThrow(/not a file in this project/);
    expect((await readSetup(file)).files).toEqual([".env"]);
    // An answer that changes nothing.
    await saveSetup(file, {}, g, repo);
    expect(await readSetup(file)).toEqual({ command: "pnpm install", files: [".env"] });
    // A file that is gone by now is no reason to refuse another command.
    rmSync(path.join(repo, ".env"));
    await saveSetup(file, { command: "" }, g, repo);
    expect(await readSetup(file)).toEqual({ command: "", files: [".env"] });
    writeFileSync(file, "{");
    expect(await readSetup(file)).toEqual(NO_SETUP);
  });

  it("is suggested from the lock file and the ignored environment files", async () => {
    const { repo } = await project({}, { "pnpm-lock.yaml": "", "package-lock.json": "", ".env.example": "", "api/x": "" });
    writeFileSync(path.join(repo, "api", ".env.local"), "");
    mkdirSync(path.join(repo, "node_modules"));
    writeFileSync(path.join(repo, "node_modules", ".env"), "");
    // Saving a link to outside the project is refused, so it is not suggested either.
    symlinkSync(tempDir(), path.join(repo, ".env.shared"), "junction");
    const { command, files } = await suggestSetup(new Git(), repo);
    expect(command).toBe("pnpm install");
    expect(files.sort()).toEqual([".env", "api/.env.local"]);
    expect(await suggestSetup(new Git(), tempRepo())).toEqual(NO_SETUP);
  });
});
