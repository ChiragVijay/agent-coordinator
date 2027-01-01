import { spawnSync } from "node:child_process";
import { existsSync, promises as fs, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { machineKey, processAlive, TurnLeases } from "../src/node/lease";
import { tempDir } from "./helpers";

/** A pid that has just ended, so no process has it. */
function deadPid(): number {
  const run = spawnSync(process.execPath, ["-e", ""]);
  if (!run.pid) throw new Error("could not start a process");
  return run.pid;
}

describe("TurnLeases", () => {
  it("lets one window run a thread's turn and shows it to the others", async () => {
    const dir = tempDir("ac-live-");
    const a = new TurnLeases(dir, { window: "a" });
    const b = new TurnLeases(dir, { window: "b" });
    expect(await a.acquire("t1")).toBeNull();
    expect(a.holds("t1")).toBe(true);
    expect(await a.elsewhere("t1")).toBeNull();
    expect(await b.elsewhere("t1")).toMatchObject({ window: "a", pid: process.pid });
    expect(await b.acquire("t1")).toMatchObject({ window: "a" });
    expect(b.holds("t1")).toBe(false);

    await a.release("t1");
    expect(await b.elsewhere("t1")).toBeNull();
    expect(await b.acquire("t1")).toBeNull();
    expect(await a.elsewhere("t1")).toMatchObject({ window: "b" });
    await b.dispose();
    expect(existsSync(path.join(dir, "t1.json"))).toBe(false);
  });

  it("keeps leases out of git", async () => {
    const dir = tempDir("ac-live-");
    await new TurnLeases(dir).acquire("t1");
    expect(readFileSync(path.join(dir, ".gitignore"), "utf8")).toBe("*\n");
  });

  it("takes over a lease whose window has closed", async () => {
    const dir = tempDir("ac-live-");
    const pid = deadPid();
    expect(processAlive(pid)).toBe(false);
    writeFileSync(
      path.join(dir, "t1.json"),
      JSON.stringify({ pid, host: machineKey(), window: "gone", at: new Date().toISOString() }),
    );
    const b = new TurnLeases(dir, { window: "b" });
    expect(await b.elsewhere("t1")).toBeNull();
    expect(await b.acquire("t1")).toBeNull();
    expect(JSON.parse(readFileSync(path.join(dir, "t1.json"), "utf8"))).toMatchObject({ window: "b" });
  });

  it("lets only one of two windows take over a closed window's lease", async () => {
    const dir = tempDir("ac-live-");
    for (let round = 0; round < 10; round++) {
      writeFileSync(
        path.join(dir, "t1.json"),
        JSON.stringify({ pid: deadPid(), host: machineKey(), window: `gone-${round}`, at: new Date().toISOString() }),
      );
      const a = new TurnLeases(dir, { window: `a-${round}` });
      const b = new TurnLeases(dir, { window: `b-${round}` });
      const results = await Promise.all([a.acquire("t1"), b.acquire("t1")]);
      expect(results.filter((r) => r === null)).toHaveLength(1);
      expect([a.holds("t1"), b.holds("t1")].filter(Boolean)).toHaveLength(1);
      const winner = JSON.parse(readFileSync(path.join(dir, "t1.json"), "utf8")) as { window: string };
      expect(winner.window).toBe(a.holds("t1") ? `a-${round}` : `b-${round}`);
      await a.dispose();
      await b.dispose();
    }
  });

  it("does not remove the lease of a window that took over while this one was looking", async () => {
    const dir = tempDir("ac-live-");
    const file = path.join(dir, "t1.json");
    writeFileSync(file, JSON.stringify({ pid: deadPid(), host: machineKey(), window: "gone", at: new Date().toISOString() }));
    const a = new TurnLeases(dir, { window: "a" });
    const b = new TurnLeases(dir, { window: "b" });
    // b has seen the dead lease. Before b gets the lock, a removes that lease; a puts its own there while b has the lock.
    const inner = b as unknown as { read(id: string): Promise<unknown> };
    const read = inner.read.bind(b);
    let calls = 0;
    inner.read = async (id) => {
      const seen = await read(id);
      if (++calls === 1) rmSync(file);
      if (calls === 2) await a.acquire("t1");
      return seen;
    };
    const other = await b.acquire("t1");
    if (!a.holds("t1")) expect(await a.acquire("t1")).toMatchObject({ window: "b" });
    else expect(other).toMatchObject({ window: "a" });
    expect([a.holds("t1"), b.holds("t1")].filter(Boolean)).toHaveLength(1);
    await Promise.all([a.dispose(), b.dispose()]);
  });

  it("counts a lease from another machine until it stops being renewed", async () => {
    const dir = tempDir("ac-live-");
    const at = new Date("2026-01-01T12:00:00Z");
    writeFileSync(path.join(dir, "t1.json"), JSON.stringify({ pid: 1, host: "some-other-host", window: "far", at: at.toISOString() }));
    const soon = new TurnLeases(dir, { window: "b", now: () => new Date(at.getTime() + 60_000) });
    expect(await soon.elsewhere("t1")).toMatchObject({ window: "far" });
    const later = new TurnLeases(dir, { window: "c", now: () => new Date(at.getTime() + 10 * 60_000) });
    expect(await later.elsewhere("t1")).toBeNull();
    // A clock far behind the other machine's does not keep a dead lease alive.
    const behind = new TurnLeases(dir, { window: "d", now: () => new Date(at.getTime() - 2 * 60 * 60_000) });
    expect(await behind.elsewhere("t1")).toBeNull();
  });

  it("does not bring back a lease released during a heartbeat", async () => {
    const dir = tempDir("ac-live-");
    const a = new TurnLeases(dir, { window: "a" });
    for (let round = 0; round < 40; round++) {
      await a.acquire("t1");
      const beat = a.beat();
      await a.release("t1");
      await beat;
      expect(existsSync(path.join(dir, "t1.json"))).toBe(false);
    }
    expect(await new TurnLeases(dir, { window: "b" }).acquire("t1")).toBeNull();
  });

  it.each([
    ["nobody has", false],
    ["a closed window had", true],
  ])("gives a window a lease that %s, however many of its calls take it at once", async (_who, closed) => {
    const dir = tempDir("ac-live-");
    const pid = deadPid();
    const b = new TurnLeases(dir, { window: "b" });
    for (let round = 0; round < 20; round++) {
      if (closed) writeFileSync(path.join(dir, "t1.json"), JSON.stringify({ pid, host: machineKey(), window: "gone", at: new Date().toISOString() }));
      const a = new TurnLeases(dir, { window: "a" });
      expect(await Promise.all([a.acquire("t1"), a.acquire("t1"), a.acquire("t1")])).toEqual([null, null, null]);
      expect(a.holds("t1")).toBe(true);
      expect(await b.acquire("t1")).toMatchObject({ window: "a" });
      await a.release("t1");
      expect(a.holds("t1")).toBe(false);
      expect(readdirSync(dir)).toEqual([".gitignore"]);
    }
  });

  it("does not fail when one call is slow to put the lease in place while another one does", async () => {
    const dir = tempDir("ac-live-");
    const a = new TurnLeases(dir, { window: "a" });
    const link = fs.link;
    let calls = 0;
    fs.link = async (...args) => {
      if (++calls === 2) await new Promise((r) => setTimeout(r, 100));
      return link(...args);
    };
    try {
      expect(await Promise.all([a.acquire("t1"), a.acquire("t1")])).toEqual([null, null]);
    } finally {
      fs.link = link;
    }
    expect(calls).toBeGreaterThan(0);
    expect(a.holds("t1")).toBe(true);
    await a.dispose();
  });

  it("keeps a lease that is taken again while it is let go of", async () => {
    const dir = tempDir("ac-live-");
    const a = new TurnLeases(dir, { window: "a" });
    await a.acquire("t1");
    const inner = a as unknown as { read(id: string): Promise<unknown> };
    const read = inner.read.bind(a);
    let again: Promise<unknown> | undefined;
    inner.read = async (id) => {
      const seen = await read(id);
      if (!again) {
        again = a.acquire("t1");
        await new Promise((r) => setTimeout(r, 100));
      }
      return seen;
    };
    await a.release("t1");
    expect(await again).toBeNull();
    expect(a.holds("t1")).toBe(true);
    expect(await new TurnLeases(dir, { window: "b" }).elsewhere("t1")).toMatchObject({ window: "a" });
    await a.release("t1");
    expect(existsSync(path.join(dir, "t1.json"))).toBe(false);
  });

  it("refuses names that are not thread ids", async () => {
    await expect(new TurnLeases(tempDir("ac-live-")).acquire("../escape")).rejects.toThrow(/thread id/);
  });
});

describe("machineKey", () => {
  it("tells WSL apart from the Windows machine it runs on, and one distribution from another", () => {
    const windows = machineKey("DESKTOP-1", "win32", "10.0.22631", undefined);
    const ubuntu = machineKey("DESKTOP-1", "linux", "5.15.153.1-microsoft-standard-WSL2", "Ubuntu");
    const debian = machineKey("DESKTOP-1", "linux", "5.15.153.1-microsoft-standard-WSL2", "Debian");
    expect(new Set([windows, ubuntu, debian]).size).toBe(3);
    // Found from the kernel name when the distribution's name is not in the environment.
    expect(machineKey("DESKTOP-1", "linux", "4.4.0-19041-Microsoft", undefined)).not.toBe(windows);
    expect(machineKey("box", "linux", "6.8.0-45-generic", undefined)).toBe(machineKey("box", "linux", "6.8.0-45-generic", undefined));
  });

  it("does not take over a WSL window's lease from Windows, even when its pid is unused here", async () => {
    const dir = tempDir("ac-live-");
    const at = new Date("2026-01-01T12:00:00Z");
    const wsl = machineKey(os.hostname(), "linux", "5.15.153.1-microsoft-standard-WSL2", "Ubuntu-test");
    writeFileSync(path.join(dir, "t1.json"), JSON.stringify({ pid: deadPid(), host: wsl, window: "wsl", at: at.toISOString() }));
    const here = new TurnLeases(dir, { window: "win", now: () => new Date(at.getTime() + 60_000) });
    expect(await here.elsewhere("t1")).toMatchObject({ window: "wsl" });
    expect(await here.acquire("t1")).toMatchObject({ window: "wsl" });
  });
});
