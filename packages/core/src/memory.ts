/**
 * memory.md is plain Markdown that the user can edit in any editor. A "section" is a level-2
 * heading (`## Goals`) and everything up to the next one. Text before the first section is
 * the preamble (usually the `# Project memory` title). Browser-safe.
 */

export interface ParsedSection {
  heading: string;
  body: string;
}

export interface ParsedMemory {
  preamble: string;
  sections: ParsedSection[];
}

const FENCE = /^\s{0,3}(```|~~~)/;
const H2 = /^##\s+(.+?)\s*#*\s*$/;

export function parseMemory(text: string): ParsedMemory {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const preamble: string[] = [];
  const sections: { heading: string; lines: string[] }[] = [];
  let fence: string | null = null;

  for (const line of lines) {
    const f = FENCE.exec(line);
    if (f) {
      const marker = f[1] ?? "";
      if (fence === null) fence = marker;
      else if (fence === marker) fence = null;
    }
    const h = fence === null && !f ? H2.exec(line) : null;
    if (h) {
      sections.push({ heading: (h[1] ?? "").trim(), lines: [] });
    } else if (sections.length > 0) {
      sections.at(-1)!.lines.push(line);
    } else {
      preamble.push(line);
    }
  }

  return {
    preamble: trimBlankLines(preamble.join("\n")),
    sections: sections.map((s) => ({ heading: s.heading, body: trimBlankLines(s.lines.join("\n")) })),
  };
}

export function serializeMemory(memory: ParsedMemory): string {
  const parts: string[] = [];
  if (memory.preamble) parts.push(memory.preamble);
  for (const s of memory.sections) {
    parts.push(s.body ? `## ${s.heading}\n\n${s.body}` : `## ${s.heading}`);
  }
  return parts.join("\n\n") + "\n";
}

/**
 * Headings used by more than one section. The sidebar never creates these, but a hand edit or
 * a git merge can. A duplicated heading does not say which section is meant, so nothing
 * writes to it until the user renames one in memory.md.
 */
export function duplicateHeadings(sections: readonly { heading: string }[]): Set<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { heading } of sections) {
    if (seen.has(heading)) duplicates.add(heading);
    seen.add(heading);
  }
  return duplicates;
}

/** Removes leading and trailing blank lines but keeps indentation of the first real line. */
function trimBlankLines(text: string): string {
  return text.replace(/^(?:[ \t]*\n)+/, "").trimEnd();
}

/** Stable, dependency-free 32-bit FNV-1a hash of a section body (whitespace-normalized). */
export function hashBody(body: string): string {
  const s = body.replace(/\r\n?/g, "\n").trim();
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

export const DEFAULT_MEMORY = serializeMemory({
  preamble: "# Project memory",
  sections: [
    { heading: "Goals", body: "" },
    { heading: "Decisions", body: "" },
    { heading: "Conventions", body: "" },
    { heading: "Open questions", body: "" },
  ],
});

/** Line diff for showing a proposal: unchanged, added and removed lines in order (LCS). */
export type DiffLine = { kind: "same" | "add" | "del"; text: string };

export function diffLines(before: string, after: string): DiffLine[] {
  const a = before ? before.split("\n") : [];
  const b = after ? after.split("\n") : [];
  const n = a.length;
  const m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => Array.from({ length: m + 1 }, () => 0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", text: a[i]! });
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      out.push({ kind: "del", text: a[i++]! });
    } else {
      out.push({ kind: "add", text: b[j++]! });
    }
  }
  while (i < n) out.push({ kind: "del", text: a[i++]! });
  while (j < m) out.push({ kind: "add", text: b[j++]! });
  return out;
}
