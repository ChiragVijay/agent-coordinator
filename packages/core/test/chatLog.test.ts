import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { copyStore, FileStore, REPO_GITIGNORE } from "../src/node/index";
import { git, tempDir, tempRepo } from "./helpers";

const event = (text: string) => ({ v: 1 as const, ts: "2026-01-01T00:00:00.000Z", type: "user-message" as const, payload: { text } });

describe("the chat's log on disk", () => {
  it("is appended to, read back past damaged lines, and set aside under a name of its own", async () => {
    const store = new FileStore(tempDir(), "extension");
    await store.ensureLayout();
    expect(await store.readChat()).toEqual([]);
    await store.appendChat(event("one"));
    writeFileSync(path.join(store.root, "chat.jsonl"), 'not json\n{"v":1}\n', { flag: "a" });
    await store.appendChat(event("two"));
    expect(await store.readChat()).toEqual([event("one"), event("two")]);

    const at = new Date("2026-02-03T04:05:06.789Z");
    await store.setChatAside(at);
    expect(await store.readChat()).toEqual([]);
    await store.setChatAside(at); // Nothing to set aside.
    await store.appendChat(event("three"));
    await store.setChatAside(at);
    expect(readdirSync(store.root).filter((f) => f.startsWith("chat"))).toEqual(["chat-20260203T040506-2.jsonl", "chat-20260203T040506.jsonl"]);
  });

  it("moves along when the project's storage is switched", async () => {
    const from = new FileStore(tempDir(), "extension");
    await from.appendChat(event("one"));
    const to = new FileStore(tempDir(), "repo");
    await copyStore(from.root, to.root);
    expect(await to.readChat()).toEqual([event("one")]);
  });

  it("stays out of git in a .coordinator folder, new or made by an earlier version", async () => {
    for (const before of [null, "# Agent Coordinator\r\nthreads/*.jsonl\r\nmine.txt"]) {
      const repo = tempRepo();
      const root = path.join(repo, ".coordinator");
      const store = new FileStore(root, "repo");
      await store.ensureLayout();
      const ignore = path.join(root, ".gitignore");
      if (before !== null) writeFileSync(ignore, before);
      await store.ensureLayout();
      const text = readFileSync(ignore, "utf8");
      expect(text).toBe(before === null ? REPO_GITIGNORE : `${before}\nchat*.jsonl\n`);
      // Only once, however often the project is opened.
      await store.ensureLayout();
      expect(readFileSync(ignore, "utf8")).toBe(text);

      await store.appendChat(event("private"));
      await store.setChatAside(new Date());
      await store.appendChat(event("private too"));
      expect(git(repo, "status", "--porcelain", "-uall").trim()).toBe("?? .coordinator/.gitignore");
    }
  });
});
