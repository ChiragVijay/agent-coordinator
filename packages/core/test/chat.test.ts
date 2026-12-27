import { describe, expect, it } from "vitest";
import { nameFromTask, replyParts } from "../src/index";

describe("replyParts", () => {
  const block = '```coordinator\n{"suggest":[]}\n```';

  it("takes the action block out of a finished reply", () => {
    expect(replyParts(`Two threads are done.\n\n${block}`)).toMatchObject({ text: "Two threads are done.", blocks: ['{"suggest":[]}'] });
    expect(replyParts(`Before.\n${block}\nAfter.`)).toMatchObject({ text: "Before.\n\nAfter.", blocks: ['{"suggest":[]}'] });
  });

  it("never shows any of the block while the reply streams", () => {
    const reply = `Here is the plan.\n\n${block}`;
    for (let i = 1; i <= reply.length; i++) expect(replyParts(reply.slice(0, i)).text).not.toMatch(/`|suggest/);
  });

  it("leaves other code blocks alone", () => {
    const reply = "Run this:\n\n```sh\npnpm test\n```";
    expect(replyParts(reply)).toMatchObject({ text: reply, blocks: [] });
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
