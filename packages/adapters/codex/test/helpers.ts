import { chmodSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach } from "vitest";
import type { AgentEvent } from "@agent-coordinator/core";
import type { SessionListener } from "@agent-coordinator/core/node";

export const FAKE_CODEX = fileURLToPath(new URL("./fixtures/fake-codex.mjs", import.meta.url));

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

export function tempDir(prefix = "ac-codex-"): string {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), prefix)));
  // Codex can still be writing here for a moment after it is closed. rmSync would not look again for new files.
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return dir;
}

/**
 * A `codex` launcher for the fake: a shell script on macOS and Linux, a .cmd file on Windows
 * (so the cmd.exe route the real npm install takes is the one under test).
 */
export function fakeCodex(dir = tempDir("ac-bin-")): string {
  if (process.platform === "win32") {
    const file = path.join(dir, "codex.cmd");
    writeFileSync(file, `@"${process.execPath}" "${FAKE_CODEX}" %*\r\n`);
    return file;
  }
  const file = path.join(dir, "codex");
  writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CODEX}" "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}

/** A listener that records everything and lets a test wait for a given event. */
export function recorder() {
  const events: AgentEvent[] = [];
  const deltas: string[] = [];
  const activity: (string | null)[] = [];
  let closed = false;
  const waiters: { test: (e: AgentEvent) => boolean; resolve: (e: AgentEvent) => void }[] = [];
  const listener: SessionListener = {
    event(e) {
      events.push(e);
      for (const w of waiters.slice()) {
        if (w.test(e)) {
          waiters.splice(waiters.indexOf(w), 1);
          w.resolve(e);
        }
      }
    },
    delta: (_id, text) => deltas.push(text),
    activity: (text) => activity.push(text),
    closed: () => {
      closed = true;
    },
  };
  return {
    listener,
    events,
    deltas,
    activity,
    get closed() {
      return closed;
    },
    /** Resolves with the first event of `type` (already seen or still to come). */
    next<T extends AgentEvent["type"]>(type: T, timeoutMs = 15_000): Promise<Extract<AgentEvent, { type: T }>> {
      const seen = events.find((e) => e.type === type);
      if (seen) return Promise.resolve(seen as Extract<AgentEvent, { type: T }>);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${type} event within ${timeoutMs} ms`)), timeoutMs);
        waiters.push({
          test: (e) => e.type === type,
          resolve: (e) => {
            clearTimeout(timer);
            resolve(e as Extract<AgentEvent, { type: T }>);
          },
        });
      });
    },
    clear() {
      events.length = 0;
      deltas.length = 0;
    },
  };
}
