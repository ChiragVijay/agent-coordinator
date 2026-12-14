import { describe, expect, it } from "vitest";
import { addedFileDiff, diffStats, parseUnifiedDiff, unquote } from "../src/diff";

const SAMPLE = [
  "diff --git a/src/app.ts b/src/app.ts",
  "index 1111111..2222222 100644",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -1,3 +1,4 @@",
  " const a = 1;",
  "-const b = 2;",
  "+const b = 3;",
  "+const c = 4;",
  " export { a };",
  "diff --git a/docs/new file.md b/docs/new file.md",
  "new file mode 100644",
  "index 0000000..3333333",
  "--- /dev/null",
  "+++ b/docs/new file.md",
  "@@ -0,0 +1,2 @@",
  "+# Title",
  "+",
  "\\ No newline at end of file",
  "diff --git a/old.txt b/old.txt",
  "deleted file mode 100644",
  "--- a/old.txt",
  "+++ /dev/null",
  "@@ -1 +0,0 @@",
  "-gone",
  "diff --git a/a.txt b/b.txt",
  "similarity index 90%",
  "rename from a.txt",
  "rename to b.txt",
  "diff --git a/logo.png b/logo.png",
  "Binary files a/logo.png and b/logo.png differ",
  "",
].join("\n");

describe("parseUnifiedDiff", () => {
  it("reads updates, new files, deletions, renames and binaries", () => {
    const files = parseUnifiedDiff(SAMPLE);
    expect(files.map((f) => [f.path, f.kind, f.added, f.removed, f.binary])).toEqual([
      ["src/app.ts", "update", 2, 1, false],
      ["docs/new file.md", "add", 2, 0, false],
      ["old.txt", "delete", 0, 1, false],
      ["b.txt", "rename", 0, 0, false],
      ["logo.png", "update", 0, 0, true],
    ]);
    expect(files[3]?.oldPath).toBe("a.txt");
    expect(files[0]?.hunks[0]?.lines).toEqual([
      { op: " ", text: "const a = 1;" },
      { op: "-", text: "const b = 2;" },
      { op: "+", text: "const b = 3;" },
      { op: "+", text: "const c = 4;" },
      { op: " ", text: "export { a };" },
    ]);
    expect(diffStats(files)).toEqual({ files: 5, added: 4, removed: 2 });
  });

  it("keeps counting past the line cap but stops keeping text", () => {
    const body = Array.from({ length: 10 }, (_, i) => `+line ${i}`).join("\n");
    const [file] = parseUnifiedDiff(`diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +1,10 @@\n${body}\n`, 4);
    expect(file?.added).toBe(10);
    expect(file?.hunks[0]?.lines).toHaveLength(4);
    expect(file?.truncated).toBe(true);
  });

  it("decodes paths git quoted", () => {
    expect(unquote('"caf\\303\\251 \\"x\\".txt"')).toBe('café "x".txt');
    const [file] = parseUnifiedDiff('diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"\n--- "a/caf\\303\\251.txt"\n+++ "b/caf\\303\\251.txt"\n@@ -1 +1 @@\n-a\n+b\n');
    expect(file?.path).toBe("café.txt");
  });
});

describe("addedFileDiff", () => {
  it("turns an untracked file into an all-added diff, CRLF or not", () => {
    const f = addedFileDiff("new.txt", "one\r\ntwo\r\n");
    expect(f).toMatchObject({ kind: "add", added: 2, removed: 0, binary: false });
    expect(f.hunks[0]?.lines.map((l) => l.text)).toEqual(["one", "two"]);
    expect(addedFileDiff("img.png", null).binary).toBe(true);
  });
});
