import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { copyStore, FileStore, REPO_GITIGNORE } from "../src/node/index";
import { git, tempDir, tempRepo } from "./helpers";

const event = (text: string) => ({ v: 1 as const, ts: "2026-01-01T00:00:00.000Z", type: "user-message" as const, payload: { text } });

const chat = async (store: FileStore) => (await store.readChatFrom(0)).records;

describe("the chat's log on disk", () => {
  it("is appended to, and read back past damaged lines", async () => {
    const store = new FileStore(tempDir(), "extension");
    await store.ensureLayout();
    expect(await chat(store)).toEqual([]);
    await store.appendChat(event("one"));
    writeFileSync(path.join(store.root, "chat.jsonl"), 'not json\n{"v":1}\n', { flag: "a" });
    await store.appendChat(event("two"));
    expect(await chat(store)).toEqual([event("one"), event("two")]);
  });

  it("moves along when the project's storage is switched", async () => {
    const from = new FileStore(tempDir(), "extension");
    await from.appendChat(event("one"));
    const to = new FileStore(tempDir(), "repo");
    await copyStore(from.root, to.root);
    expect(await chat(to)).toEqual([event("one")]);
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
      writeFileSync(path.join(root, "chat-20260101T000000.jsonl"), "one set aside by an earlier version");
      expect(git(repo, "status", "--porcelain", "-uall").trim()).toBe("?? .coordinator/.gitignore");
    }
  });
});
