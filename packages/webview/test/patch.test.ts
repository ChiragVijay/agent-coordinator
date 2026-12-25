import { processFile } from "@pierre/diffs";
import { addedFileDiff, parseUnifiedDiff } from "@agent-coordinator/core";
import { describe, expect, it, vi } from "vitest";
import { lineAfter, patchOf } from "../src/components/patch";

const git = (header: string, body: string) => `diff --git ${header}\n${body}\n`;
const parsed = (patch: string) => processFile(patch, { isGitDiff: true, throwOnError: true });

describe("a file's patch", () => {
  it.each([
    ["a change", git("a/src/a.ts b/src/a.ts", "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -3,3 +3,4 @@ class A {\n one\n-two\n+2\n+two and a half\n three"), "change"],
    ["a rename", git("a/old name.ts b/new name.ts", "similarity index 90%\nrename from old name.ts\nrename to new name.ts\n--- a/old name.ts\t\n+++ b/new name.ts\t\n@@ -1 +1 @@\n-a\n+b"), "change"],
    ["a deletion", git("a/a.ts b/a.ts", "deleted file mode 100644\n--- a/a.ts\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-a\n---- b"), "deleted"],
  ])("draws %s with the lines git gave", (_, text, type) => {
    const [file] = parseUnifiedDiff(text);
    const diff = parsed(patchOf(file!));
    expect(diff).toMatchObject({ name: file!.path, type });
    const lines = file!.hunks.flatMap((h) => h.lines);
    const bare = (l: string[]) => l.map((x) => x.replace(/\n$/, ""));
    expect(bare(diff!.additionLines)).toEqual(lines.filter((l) => l.op !== "-").map((l) => l.text));
    expect(bare(diff!.deletionLines)).toEqual(lines.filter((l) => l.op !== "+").map((l) => l.text));
  });

  it("draws what is left of a file that was cut short", () => {
    const complaints = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const file = addedFileDiff("new.ts", "a\nb\nc\nd\n", 2);
    expect(file.truncated).toBe(true);
    expect(parsed(patchOf(file))).toMatchObject({ type: "new", additionLines: ["a\n", "b\n"] });
    expect(complaints).not.toHaveBeenCalled();
  });
});

it("finds where a removed line was in the file as it is now", () => {
  const [file] = parseUnifiedDiff(git("a/a b/a", "--- a/a\n+++ b/a\n@@ -1,2 +1,4 @@\n+x\n+y\n one\n two\n@@ -10,3 +12,2 @@\n ten\n-eleven\n twelve"));
  expect(lineAfter(file!, 11)).toBe(13);
  const [gone] = parseUnifiedDiff(git("a/a b/a", "deleted file mode 100644\n--- a/a\n+++ /dev/null\n@@ -1 +0,0 @@\n-a"));
  expect(lineAfter(gone!, 1)).toBe(1);
});
