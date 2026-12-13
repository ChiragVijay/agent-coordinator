import { execFile, spawn, type ChildProcess } from "node:child_process";
import { access, constants, stat } from "node:fs/promises";
import * as path from "node:path";

/** How to start a program: the file to run and its arguments, ready for `spawn`. */
export interface CommandSpec {
  file: string;
  args: string[];
  /** Pass the arguments to Windows as written (only set when going through cmd.exe). */
  verbatim: boolean;
}

export interface Platform {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** True when `file` exists and can be run. */
  isExecutable(file: string): Promise<boolean>;
}

export const hostPlatform: Platform = {
  platform: process.platform,
  env: process.env,
  isExecutable: async (file) => {
    try {
      if (!(await stat(file)).isFile()) return false;
      if (process.platform !== "win32") await access(file, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
};

/** The value of an environment variable; on Windows names are case-insensitive (`Path`). */
function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== "win32") return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

/**
 * Looks for a program on PATH the way the shell would. On Windows it tries each PATHEXT
 * extension in order (so `codex.exe` before `codex.cmd`), and never the bare name, which npm
 * creates only for Unix-style shells.
 */
export async function findOnPath(name: string, host: Platform = hostPlatform): Promise<string | null> {
  const win = host.platform === "win32";
  const p = win ? path.win32 : path.posix;
  const dirs = (envValue(host.env, "PATH", host.platform) ?? "")
    .split(win ? ";" : ":")
    .map((d) => d.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
  const exts = win
    ? (envValue(host.env, "PATHEXT", host.platform) ?? ".COM;.EXE;.BAT;.CMD")
        .split(";")
        .map((e) => e.trim().toLowerCase())
        .filter((e) => e.startsWith("."))
    : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const file = p.join(dir, name + ext);
      if (await host.isExecutable(file)) return file;
    }
  }
  return null;
}

const SAFE_ARG = /^[A-Za-z0-9._=:/-]+$/;

/**
 * How to run `file` with `args`. Windows cannot start a `.cmd` or `.bat` file (which is what
 * npm installs) without cmd.exe, and Node refuses to do it implicitly, so those go through
 * `cmd.exe /d /s /c` with the path quoted. Only fixed, plain arguments are allowed on that
 * route, and paths cmd.exe would expand (`%`) or could not quote (`"`) are refused.
 */
export function commandSpec(file: string, args: readonly string[], host: Pick<Platform, "platform" | "env"> = hostPlatform): CommandSpec {
  if (host.platform !== "win32" || !/\.(cmd|bat)$/i.test(file)) return { file, args: [...args], verbatim: false };
  if (/["%]/.test(file)) throw new Error(`Cannot run ${file}: the path contains " or %, which cmd.exe would misread.`);
  for (const a of args) if (!SAFE_ARG.test(a)) throw new Error(`Refusing to pass "${a}" through cmd.exe.`);
  const comspec = envValue(host.env, "COMSPEC", host.platform) || "cmd.exe";
  return { file: comspec, args: ["/d", "/s", "/c", `"${[`"${file}"`, ...args].join(" ")}"`], verbatim: true };
}

export function spawnCommand(spec: CommandSpec, cwd: string, env: NodeJS.ProcessEnv = process.env): ChildProcess {
  return spawn(spec.file, spec.args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    windowsVerbatimArguments: spec.verbatim,
  });
}

export interface RunResult {
  code: number | null;
  output: string;
}

/** Runs a short command and collects stdout and stderr together. */
export function runCommand(spec: CommandSpec, timeoutMs: number, cwd?: string): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    execFile(
      spec.file,
      spec.args,
      { timeout: timeoutMs, windowsHide: true, windowsVerbatimArguments: spec.verbatim, maxBuffer: 1024 * 1024, ...(cwd ? { cwd } : {}) },
      (err, stdout, stderr) => {
        const output = `${stdout}\n${stderr}`.trim();
        if (!err) return resolve({ code: 0, output });
        const code = (err as { code?: unknown }).code;
        if (typeof code === "number") return resolve({ code, output });
        reject(err);
      },
    );
  });
}

/**
 * Stops a process started with `spawnCommand`. On Windows a `.cmd` launch puts cmd.exe in
 * between, so the whole tree is ended with taskkill.
 */
export function killTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  if (process.platform === "win32") {
    execFile("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true }, () => undefined);
  } else {
    child.kill("SIGTERM");
  }
}
