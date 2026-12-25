import type { DiffFile } from "@agent-coordinator/core";

const AT = /^@@ -(\d+)\S* \+(\d+)\S* @@(.*)$/;

/** The file's changes as git writes them. A file that was cut short gets the line counts it has here. */
export function patchOf(f: DiffFile): string {
  const from = f.oldPath ?? f.path;
  const head = [
    `diff --git a/${from} b/${f.path}`,
    ...(f.kind === "add" ? ["new file mode 100644"] : f.kind === "delete" ? ["deleted file mode 100644"] : []),
    ...(f.kind === "rename" ? [`rename from ${from}`, `rename to ${f.path}`] : []),
    `--- ${f.kind === "add" ? "/dev/null" : `a/${from}`}`,
    `+++ ${f.kind === "delete" ? "/dev/null" : `b/${f.path}`}`,
  ];
  const hunks = f.hunks.flatMap((h) => {
    const [, before, after, context = ""] = AT.exec(h.header) ?? [];
    if (!before || !h.lines.length) return [];
    const old = h.lines.filter((l) => l.op !== "+").length;
    const now = h.lines.filter((l) => l.op !== "-").length;
    return [`@@ -${before},${old} +${after},${now} @@${context}`, ...h.lines.map((l) => l.op + l.text)];
  });
  return `${[...head, ...hunks].join("\n")}\n`;
}

/** Where a removed line was, as a line of the file as it is now. */
export function lineAfter(f: DiffFile, removed: number): number {
  for (const h of f.hunks) {
    const at = AT.exec(h.header);
    if (!at) continue;
    let before = Number(at[1]);
    let after = Number(at[2]);
    for (const { op } of h.lines) {
      if (op !== "+" && before === removed) return Math.max(after, 1);
      if (op !== "+") before++;
      if (op !== "-") after++;
    }
  }
  return 1;
}
