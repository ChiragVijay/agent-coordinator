import { describe, expect, it } from "vitest";
import { DEFAULT_MEMORY, diffLines, duplicateHeadings, hashBody, parseMemory, serializeMemory } from "../src/memory";

describe("parseMemory", () => {
  it("splits preamble and level-2 sections", () => {
    const m = parseMemory("# Project memory\n\nIntro.\n\n## Goals\n\n- one\n- two\n\n## Decisions\n- a\n");
    expect(m.preamble).toBe("# Project memory\n\nIntro.");
    expect(m.sections).toEqual([
      { heading: "Goals", body: "- one\n- two" },
      { heading: "Decisions", body: "- a" },
    ]);
  });

  it("ignores ## lines inside code fences", () => {
    const m = parseMemory("## Notes\n\n```md\n## not a heading\n```\n");
    expect(m.sections).toHaveLength(1);
    expect(m.sections[0]!.body).toContain("## not a heading");
  });

  it("keeps ### headings inside a section and handles CRLF", () => {
    const m = parseMemory("## A\r\n### sub\r\ntext\r\n");
    expect(m.sections[0]).toEqual({ heading: "A", body: "### sub\ntext" });
  });

  it("round-trips its own output", () => {
    const parsed = parseMemory(DEFAULT_MEMORY);
    expect(serializeMemory(parsed)).toBe(DEFAULT_MEMORY);
    const text = "# T\n\n## Goals\n\n- x\n\n## Empty\n";
    expect(serializeMemory(parseMemory(text))).toBe(text);
  });
});

describe("duplicateHeadings", () => {
  it("lists headings that more than one section uses", () => {
    const m = parseMemory("## A\n## B\n## A\n## C\n## A\n");
    expect([...duplicateHeadings(m.sections)]).toEqual(["A"]);
    expect(duplicateHeadings(parseMemory(DEFAULT_MEMORY).sections).size).toBe(0);
  });
});

describe("hashBody", () => {
  it("ignores surrounding whitespace and line endings", () => {
    expect(hashBody("a\r\nb\n")).toBe(hashBody("a\nb"));
    expect(hashBody("a")).not.toBe(hashBody("b"));
  });
});

describe("diffLines", () => {
  it("marks added and removed lines", () => {
    expect(diffLines("a\nb\nc", "a\nx\nc")).toEqual([
      { kind: "same", text: "a" },
      { kind: "del", text: "b" },
      { kind: "add", text: "x" },
      { kind: "same", text: "c" },
    ]);
    expect(diffLines("", "new")).toEqual([{ kind: "add", text: "new" }]);
  });
});
