import { type ChildProcess, execFile, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { messageOf } from "../ids";
import { NO_SETUP, Setup } from "../schema";
import { exists, isInside, readTextOrNull, writeFileAtomic } from "./fsutil";
import type { Git } from "./git";

/**
 * Setting up the worktrees of new tasks: which files to copy into them, and which command to run
 * there. The command runs outside the agent's sandbox, so what the user chose is kept in a file
 * outside the repository, where no task and no merge can change it.
 */
export async function readSetup(file: string): Promise<Setup> {
  const text = await readTextOrNull(file);
  try {
    return text === null ? NO_SETUP : Setup.parse(JSON.parse(text));
  } catch {
    return NO_SETUP;
  }
}

/** Keeps what the user changed about it, after a check that each file they give can be copied. */
export async function saveSetup(file: string, change: Partial<Setup>, git: Git, root: string): Promise<void> {
  const old = await readSetup(file);
  const files: string[] = [];
  for (const given of change.files ?? []) {
    const name = projectPath(given);
    if (!(await sourceOf(root, name))) throw new Error(`There is no ${name} in this project.`);
    if (!(await git.ignores(root, name))) throw new Error(`Git does not ignore ${name}. Worktrees get what is in git by themselves, so only ignored files are copied.`);
    if (!files.includes(name)) files.push(name);
  }
  await writeFileAtomic(file, `${JSON.stringify({ ...old, ...change, files: change.files ? files : old.files }, null, 2)}\n`);
}

/** How to install a project's packages, by the lock file it has. The first one found counts. */
const INSTALLS: readonly [lock: string, command: string][] = [
  ["pnpm-lock.yaml", "pnpm install"],
  ["yarn.lock", "yarn install"],
  ["bun.lock", "bun install"],
  ["bun.lockb", "bun install"],
  ["package-lock.json", "npm ci"],
  ["uv.lock", "uv sync"],
  ["poetry.lock", "poetry install"],
  ["Gemfile.lock", "bundle install"],
  ["composer.lock", "composer install"],
  ["Cargo.lock", "cargo fetch"],
  ["go.sum", "go mod download"],
];

/** What would suit the project in `root`: its package manager, and the environment files that git ignores. */
export async function suggestSetup(git: Git, root: string): Promise<Setup> {
  let command = "";
  for (const [lock, install] of INSTALLS) {
    if (!(await exists(path.join(root, lock)))) continue;
    command = install;
    break;
  }
  const ignored = await git.ignoredEntries(root).catch(() => []);
  const files: string[] = [];
  for (const file of ignored.filter((f) => /(^|\/)(\.env(\.[^/]+)?|\.dev\.vars)$/.test(f)).slice(0, 20)) {
    // One that could not be copied, such as a link to outside the project, would only be refused.
    if (await sourceOf(root, file).catch(() => null)) files.push(file);
  }
  return { command, files };
}

/**
 * Copies the files from the main folder and runs the command. Returns what went wrong in one
 * line, or null. That line is kept with the task, so it never holds what the command printed.
 */
export async function setUpWorktree(opts: {
  git: Git;
  /** The main folder. */
  from: string;
  /** The new worktree. */
  to: string;
  setup: Setup;
  output(text: string): void;
  signal: AbortSignal;
}): Promise<string | null> {
  const { git, from, to, setup, output, signal } = opts;
  try {
    for (const file of setup.files) await copyInto(git, from, to, file, output);
  } catch (err) {
    return messageOf(err);
  }
  if (!setup.command || signal.aborted) return null;
  output(`> ${setup.command}\n`);
  return runCommand(setup.command, to, output, signal);
}

async function copyInto(git: Git, from: string, to: string, file: string, output: (text: string) => void): Promise<void> {
  const name = projectPath(file);
  const target = path.join(to, name);
  // In git, or copied by an earlier try.
  if (await fs.lstat(target).catch(() => null)) return output(`${name} is there already.\n`);
  const source = await sourceOf(from, name);
  if (!source) return output(`${name} is not in ${from} any more, so it was not copied.\n`);
  // A folder on the way can be a link that the branch has, to anywhere.
  const folder = path.dirname(target);
  let there = folder;
  while (!(await exists(there))) there = path.dirname(there);
  if (!(await isInside(there, to))) throw new Error(`${name} would land outside the task's copy, so it was not copied.`);
  if (!(await git.ignores(to, name))) throw new Error(`Git does not ignore ${name} on this branch, so a merge would commit it. Add it to .gitignore there, or take it off the list in Settings.`);
  await fs.mkdir(folder, { recursive: true });
  const data = await fs.readFile(source);
  await git.noteCopy(to, name, data);
  await fs.writeFile(target, data, { flag: "wx", mode: (await fs.stat(source)).mode & 0o777 });
  output(`Copied ${name}.\n`);
}

/** A file's path from the project's folder, the way git writes it. Refuses one that leads out of it. */
function projectPath(file: string): string {
  const parts = path.normalize(file).split(path.sep);
  if (path.parse(file).root || parts[0] === ".." || parts.some((p) => p.toLowerCase() === ".git")) {
    throw new Error(`${file} is not a file in this project. Give its path from the project's folder.`);
  }
  return parts.join("/");
}

/** Where a file to copy really is, or null when there is none. Links count as what they lead to. */
async function sourceOf(root: string, name: string): Promise<string | null> {
  const real = await fs.realpath(path.join(root, name)).catch(() => null);
  if (!real) return null;
  if (!(await isInside(real, root))) throw new Error(`${name} is a link to outside this project, so it cannot be copied.`);
  if (!(await fs.stat(real)).isFile()) throw new Error(`${name} is not a file. Name each file to copy.`);
  return real;
}

/** How long a stopped command gets to end by itself. */
const GRACE_MS = 3000;
/** How long to wait for the last output of a command that is done. */
const DRAIN_MS = 500;

function runCommand(command: string, cwd: string, output: (text: string) => void, signal: AbortSignal): Promise<string | null> {
  return new Promise((resolve) => {
    // Without what VS Code sets for its own programs, as in its terminals.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(ELECTRON|VSCODE)_/i.test(name)));
    // Its own process group, except on Windows, so that stopping it stops everything it started.
    const child = spawn(command, { cwd, env, shell: true, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    let force: NodeJS.Timeout | undefined;
    const stop = () => {
      endTree(child, "SIGTERM");
      force = setTimeout(() => endTree(child, "SIGKILL"), GRACE_MS);
    };
    const done = (problem: string | null) => {
      signal.removeEventListener("abort", stop);
      resolve(problem);
    };
    signal.addEventListener("abort", stop, { once: true });
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", output);
    child.once("error", (err) => done(`The setup command did not start: ${err.message}`));
    child.once("exit", (code, by) => {
      clearTimeout(force);
      // What is left of its group. Windows has none, and may have given its number to another program by now.
      if (signal.aborted && process.platform !== "win32") endTree(child, "SIGKILL");
      const problem = code === 0 ? null : `The setup command failed (${code === null ? by : `exit ${code}`}).`;
      // Something it left running can keep its output open for good.
      const late = setTimeout(() => done(problem), DRAIN_MS);
      child.once("close", () => {
        clearTimeout(late);
        done(problem);
      });
    });
  });
}

/** Ends a command and everything it started. */
function endTree(child: ChildProcess, how: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    execFile("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true }, () => undefined);
    return;
  }
  try {
    process.kill(-child.pid, how);
  } catch {
    // All of it has ended already.
  }
}
