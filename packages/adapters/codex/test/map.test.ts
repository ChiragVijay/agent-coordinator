import { describe, expect, it } from "vitest";
import { before, itemEvent, usage } from "../src/map";

const t = (n: number) => ({ totalTokens: n, inputTokens: n, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 });

describe("Codex token use", () => {
  it("counts a turn from the totals before its first request, after a restart too", () => {
    // A resumed session: 200k used before this process; this turn's first request used 1k.
    const first = { total: t(201_000), last: t(1_000), modelContextWindow: 258_000 };
    const baseline = before(first);
    expect(baseline.totalTokens).toBe(200_000);
    const later = { total: t(203_500), last: t(2_500), modelContextWindow: 258_000 };
    expect(usage(later, baseline).lastTurn.total).toBe(3_500);
    expect(usage(later, baseline).total.total).toBe(203_500);
  });
});

describe("Codex file changes", () => {
  it("counts every line of a new file as added, even lines that start with - or +", () => {
    const e = itemEvent(
      {
        type: "fileChange",
        id: "f1",
        status: "completed",
        changes: [{ path: "/w/README.md", kind: { type: "add" }, diff: "# Notes\n- one\n- two\n+ three\n\nend\n" }],
      },
      "/w",
    );
    expect(e?.type === "file-change" && e.payload.files).toEqual([{ path: "README.md", kind: "add", added: 5, removed: 0 }]);
  });
});
