import { describe, expect, it } from "vitest";
import { nameFromTask, splitReply } from "../src/index";

describe("splitReply", () => {
  const block = '```coordinator\n{"suggest":[]}\n```';

  it("takes the action block out of a finished reply", () => {
    expect(splitReply(`Two threads are done.\n\n${block}`)).toEqual({ text: "Two threads are done.", actions: '{"suggest":[]}' });
    expect(splitReply(`Before.\n${block}\nAfter.`)).toEqual({ text: "Before.\n\nAfter.", actions: '{"suggest":[]}' });
  });

  it("never shows any of the block while the reply streams", () => {
    const reply = `Here is the plan.\n\n${block}`;
    for (let i = 1; i <= reply.length; i++) expect(splitReply(reply.slice(0, i)).text).not.toMatch(/`|suggest/);
  });

  it("leaves other code blocks alone", () => {
    const reply = "Run this:\n\n```sh\npnpm test\n```";
    expect(splitReply(reply)).toEqual({ text: reply, actions: null });
  });
});

describe("nameFromTask", () => {
  it("uses the task's first line, cut at a word", () => {
    expect(nameFromTask("Fix the login bug.\nIt fails on Safari.")).toBe("Fix the login bug");
    expect(nameFromTask("Add a function that lists every worktree of the repository, with a test")).toBe(
      "Add a function that lists every worktree of the…",
    );
    expect(nameFromTask("\n\n  ")).toBe("");
  });
});
