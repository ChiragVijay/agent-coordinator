import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { copyStore, FileStore, NewerSchemaError } from "../src/node/store";
import { openWorkspace } from "../src/node/workspace";
import { tempDir } from "./helpers";

describe("FileStore", () => {
  it("survives a restart: a new instance on the same root sees the same project and memory", async () => {
    const root = tempDir();
    const a = await openWorkspace({ root, mode: "extension", name: "demo", repoRoot: null });
    await a.memory.writeSection("Goals", "- ship M1", "user");

    const b = await openWorkspace({ root, mode: "extension", name: "ignored", repoRoot: null });
    expect(b.project.id).toBe(a.project.id);
    expect(b.project.name).toBe("demo");
    const view = await b.memory.view();
    expect(view.sections.find((s) => s.heading === "Goals")?.body).toBe("- ship M1");
  });

  it("refuses data written by a newer schema", async () => {
    const root = tempDir();
    writeFileSync(
      path.join(root, "project.json"),
      JSON.stringify({ schemaVersion: 99, id: "x", name: "x", storageMode: "extension", createdAt: "" }),
    );
    await expect(new FileStore(root, "extension").loadProject()).rejects.toBeInstanceOf(NewerSchemaError);
  });

  it("writes a .gitignore in repo mode that keeps logs and worktrees out of git", async () => {
    const root = path.join(tempDir(), ".coordinator");
    const store = new FileStore(root, "repo");
    await store.ensureLayout();
    const ignore = readFileSync(path.join(root, ".gitignore"), "utf8");
    expect(ignore).toContain("threads/*.jsonl");
    expect(ignore).toContain("wt/");
    expect(store.worktreeRoot).toBe(path.join(root, "wt"));
  });

  it("writes no .gitignore in extension mode", async () => {
    const root = tempDir();
    await new FileStore(root, "extension").ensureLayout();
    expect(existsSync(path.join(root, ".gitignore"))).toBe(false);
  });

  it("rejects thread ids that could escape the folder", async () => {
    const store = new FileStore(tempDir(), "extension");
    await expect(store.readThread("../x")).rejects.toThrow(/Invalid id/);
  });

  it("treats a corrupt sidecar file as missing", async () => {
    const root = tempDir();
    const store = new FileStore(root, "extension");
    await store.ensureLayout();
    writeFileSync(path.join(root, "memory.meta.json"), "{not json");
    expect(await store.readMemoryMeta()).toEqual({ v: 1, sections: {} });
  });

  it("copies a store to a new root without worktrees", async () => {
    const from = tempDir();
    const ws = await openWorkspace({ root: from, mode: "extension", name: "demo", repoRoot: null });
    await ws.memory.writeSection("Goals", "- moved", "user");
    writeFileSync(path.join(from, "wt-marker"), "");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(path.join(from, "wt", "t1"), { recursive: true });

    const to = path.join(tempDir(), ".coordinator");
    await copyStore(from, to);
    expect(readFileSync(path.join(to, "memory.md"), "utf8")).toContain("- moved");
    expect(existsSync(path.join(to, "wt"))).toBe(false);
  });
});
