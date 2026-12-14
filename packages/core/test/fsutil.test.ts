import { appendFileSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { appendJsonLine, KeyedQueue, readJsonLines, readJsonLinesFrom, writeFileAtomic } from "../src/node/fsutil";
import { tempDir } from "./helpers";

const any = (raw: unknown) => raw as { n: number };

describe("JSONL", () => {
  it("appends one record per line", async () => {
    const file = path.join(tempDir(), "log.jsonl");
    for (let n = 0; n < 3; n++) await appendJsonLine(file, { n });
    const { records, skipped } = await readJsonLines(file, any);
    expect(records.map((r) => r.n)).toEqual([0, 1, 2]);
    expect(skipped).toBe(0);
  });

  it("skips a torn last line on replay and recovers on the next append", async () => {
    const file = path.join(tempDir(), "log.jsonl");
    await appendJsonLine(file, { n: 1 });
    appendFileSync(file, '{"n":2,"tor'); // simulated crash mid-append
    let read = await readJsonLines(file, any);
    expect(read.records).toEqual([{ n: 1 }]);
    expect(read.skipped).toBe(1);

    await appendJsonLine(file, { n: 3 });
    read = await readJsonLines(file, any);
    expect(read.records).toEqual([{ n: 1 }, { n: 3 }]);
    expect(read.skipped).toBe(1);
  });

  it("counts records that fail validation as skipped", async () => {
    const file = path.join(tempDir(), "log.jsonl");
    await appendJsonLine(file, { n: 1 });
    await appendJsonLine(file, { bad: true });
    const read = await readJsonLines(file, (raw) => (typeof (raw as { n?: unknown }).n === "number" ? any(raw) : null));
    expect(read).toEqual({ records: [{ n: 1 }], skipped: 1 });
  });

  it("returns nothing for a missing file", async () => {
    expect(await readJsonLines(path.join(tempDir(), "none.jsonl"), any)).toEqual({ records: [], skipped: 0 });
  });

  it("serializes concurrent appends so lines never interleave", async () => {
    const file = path.join(tempDir(), "log.jsonl");
    const q = new KeyedQueue();
    await Promise.all(Array.from({ length: 50 }, (_, n) => q.run(file, () => appendJsonLine(file, { n, pad: "x".repeat(2000) }))));
    const { records, skipped } = await readJsonLines(file, any);
    expect(skipped).toBe(0);
    expect(records.map((r) => r.n)).toEqual(Array.from({ length: 50 }, (_, n) => n));
  });
});

describe("writeFileAtomic", () => {
  it("replaces the file and leaves no temp files", async () => {
    const dir = tempDir();
    const file = path.join(dir, "sub", "a.json");
    await writeFileAtomic(file, "one");
    await writeFileAtomic(file, "two");
    expect(readFileSync(file, "utf8")).toBe("two");
    expect(readdirSync(path.dirname(file))).toEqual(["a.json"]);
  });
});

describe("readJsonLinesFrom", () => {
  it("reads complete lines from an offset and leaves a half-written last line for later", async () => {
    const file = path.join(tempDir("ac-tail-"), "log.jsonl");
    const keep = (raw: unknown) => raw as { n: number };
    writeFileSync(file, '{"n":1}\n{"n":2}\n{"n":');
    const first = await readJsonLinesFrom(file, 0, keep);
    expect(first.records).toEqual([{ n: 1 }, { n: 2 }]);
    expect(first.reset).toBe(false);
    appendFileSync(file, '3}\n');
    const next = await readJsonLinesFrom(file, first.end, keep);
    expect(next.records).toEqual([{ n: 3 }]);
    expect(await readJsonLinesFrom(file, next.end, keep)).toMatchObject({ records: [], end: next.end });
    // A file shorter than what was read was replaced: read it from the start.
    writeFileSync(file, '{"n":9}\n');
    expect(await readJsonLinesFrom(file, next.end, keep)).toMatchObject({ records: [{ n: 9 }], reset: true });
  });
});
