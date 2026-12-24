import { describe, expect, it } from "vitest";
import { before, itemEvent, script, usage } from "../src/map";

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

describe("Codex commands", () => {
  // Quoting as Codex 0.180 reports it, checked against the real one.
  it.each([
    ["/bin/bash -lc 'pnpm test && echo hi'", "pnpm test && echo hi"],
    [`/bin/zsh -lc "rm -f 'a b'"`, "rm -f 'a b'"],
    [`bash -c "echo \\"\\$HOME\\" \\\\n"`, `echo "$HOME" \\n`],
    ["/bin/bash -lc ls", "ls"],
    ["/bin/bash -lc 'rm -f a\nrm -f b'", "rm -f a\nrm -f b"],
    [`"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command 'Get-ChildItem'`, "Get-ChildItem"],
    // Anything else stays as it came.
    ["git status --short", "git status --short"],
    ["/bin/bash -lc 'ls' extra", "/bin/bash -lc 'ls' extra"],
    ["/bin/bash -lc 'open", "/bin/bash -lc 'open"],
    ["python -c 'print(1)'", "python -c 'print(1)'"],
  ])("shows %s as %s", (line, shown) => expect(script(line)).toBe(shown));
});
