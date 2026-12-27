import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";

/**
 * Writes a whole file so that a crash leaves either the old or the new content, never a mix:
 * write a temp file next to it, fsync it, rename over the target, then fsync the directory.
 */
export async function writeFileAtomic(file: string, data: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const handle = await fs.open(tmp, "w");
  try {
    await handle.writeFile(data, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await renameWithRetry(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
  await syncDir(path.dirname(file));
}

/** Windows errors that mean another program (an editor, a virus scanner) briefly has the file open. */
const BUSY = new Set(["EPERM", "EACCES", "EBUSY"]);

/**
 * On Windows a rename over a file fails while another program has it open, which usually
 * lasts milliseconds, so it is retried for about a second. Elsewhere a rename is not blocked.
 */
export async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fs.rename(from, to);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || !code || !BUSY.has(code) || attempt >= 10) throw err;
      await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}

/** fsync a directory so a rename or a new file survives power loss. Not supported on Windows. */
async function syncDir(dir: string): Promise<void> {
  if (process.platform === "win32") return;
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(dir, "r");
    await handle.sync();
  } catch {
    // Best-effort: some file systems refuse to fsync a directory.
  } finally {
    await handle?.close();
  }
}

/**
 * Appends one JSON value as a line and fsyncs it. If an earlier crash left a torn last line
 * without a newline, a newline is written first so the new record starts on its own line.
 */
export async function appendJsonLine(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const line = JSON.stringify(value) + "\n";
  const handle = await fs.open(file, "a+");
  try {
    const { size } = await handle.stat();
    let prefix = "";
    if (size > 0) {
      const last = Buffer.alloc(1);
      await handle.read(last, 0, 1, size - 1);
      if (last[0] !== 0x0a) prefix = "\n";
    }
    await handle.appendFile(prefix + line, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export interface JsonlRead<T> {
  records: T[];
  /** Lines that were not valid JSON or failed validation (e.g. a torn last line). */
  skipped: number;
}

/** Reads a JSONL file, skipping lines that do not parse or validate instead of throwing. */
export async function readJsonLines<T>(file: string, validate: (raw: unknown) => T | null): Promise<JsonlRead<T>> {
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (err) {
    if (isNotFound(err)) return { records: [], skipped: 0 };
    throw err;
  }
  return parseJsonLines(text, validate);
}

/** Parses JSONL text, counting lines that are not JSON or fail validation instead of throwing. */
function parseJsonLines<T>(text: string, validate: (raw: unknown) => T | null): JsonlRead<T> {
  const records: T[] = [];
  let skipped = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      skipped++;
      continue;
    }
    const v = validate(raw);
    if (v === null) skipped++;
    else records.push(v);
  }
  return { records, skipped };
}

export interface JsonlTail<T> extends JsonlRead<T> {
  /** Byte offset just past the last complete line read; pass it as `from` next time. */
  end: number;
  /** The file is shorter than `from` (it was replaced): these records are read from its start. */
  reset: boolean;
}

/**
 * Reads the complete lines of a JSONL file from byte offset `from` on. A last line without its
 * newline may still be being written (by another process) and is left for the next read.
 */
export async function readJsonLinesFrom<T>(
  file: string,
  from: number,
  validate: (raw: unknown) => T | null,
): Promise<JsonlTail<T>> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, "r");
  } catch (err) {
    if (isNotFound(err)) return { records: [], skipped: 0, end: 0, reset: from > 0 };
    throw err;
  }
  try {
    const { size } = await handle.stat();
    const reset = size < from;
    const start = reset ? 0 : from;
    if (size === start) return { records: [], skipped: 0, end: start, reset };
    const buf = Buffer.alloc(size - start);
    let got = 0;
    while (got < buf.length) {
      const { bytesRead } = await handle.read(buf, got, buf.length - got, start + got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    const lastNewline = buf.lastIndexOf(0x0a, got - 1);
    if (lastNewline < 0) return { records: [], skipped: 0, end: start, reset };
    return { ...parseJsonLines(buf.toString("utf8", 0, lastNewline), validate), end: start + lastNewline + 1, reset };
  } finally {
    await handle.close();
  }
}

export async function readTextOrNull(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

export async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export function isNotFound(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "ENOENT";
}

/** Runs async tasks one at a time per key, so concurrent writers to one file never interleave. */
export class KeyedQueue {
  private tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const next = prev.then(task, task);
    const tail = next.catch(() => undefined);
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return next;
  }
}

/**
 * True when two paths name the same folder, following symbolic links where they exist (git
 * prints real paths; a temp folder on macOS is reached through /var -> /private/var). Windows
 * paths compare without case, as `path.relative` already does there.
 */
export async function sameFolder(a: string, b: string): Promise<boolean> {
  return isAmongFolders(a, [b]);
}

/** True when `target` is `folder` or in it, once links are followed. */
export async function isInside(target: string, folder: string): Promise<boolean> {
  const [x, y] = await Promise.all([target, folder].map((p) => fs.realpath(p)));
  const way = path.relative(y as string, x as string);
  return !path.isAbsolute(way) && way.split(path.sep)[0] !== "..";
}

/** True when `dir` is the same folder as any of `folders` (see `sameFolder`; nulls are ignored). */
export async function isAmongFolders(dir: string, folders: readonly (string | null)[]): Promise<boolean> {
  const real = (p: string) => fs.realpath(p).catch(() => path.resolve(p));
  const [x, ...ys] = await Promise.all([dir, ...folders.filter((f): f is string => f !== null)].map(real));
  return ys.some((y) => path.relative(x as string, y) === "");
}
