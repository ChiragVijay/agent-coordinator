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
async function renameWithRetry(from: string, to: string): Promise<void> {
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
