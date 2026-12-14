/**
 * A thread's changes against its base branch, parsed from `git diff` output. Browser-safe, so
 * the webview can share the types and the extension host can share the parser.
 */
import { z } from "zod";

export const PatchLine = z.object({
  /** `+` added, `-` removed, ` ` context. */
  op: z.enum(["+", "-", " "]),
  text: z.string(),
});
export type PatchLine = z.infer<typeof PatchLine>;

export const DiffHunk = z.object({ header: z.string(), lines: z.array(PatchLine) });
export type DiffHunk = z.infer<typeof DiffHunk>;

export const DiffFile = z.object({
  path: z.string(),
  /** The path before a rename, when the file moved. */
  oldPath: z.string().nullable(),
  kind: z.enum(["add", "delete", "update", "rename"]),
  binary: z.boolean(),
  added: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative(),
  hunks: z.array(DiffHunk),
  /** True when hunks were cut short to keep the review fast; the counts are still complete. */
  truncated: z.boolean(),
});
export type DiffFile = z.infer<typeof DiffFile>;

export const DiffStats = z.object({
  files: z.number().int().nonnegative(),
  added: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative(),
});
export type DiffStats = z.infer<typeof DiffStats>;

export const ThreadDiff = z.object({
  /** The commit the thread's changes are measured from (where it forked off its base branch). */
  base: z.string(),
  files: z.array(DiffFile),
});
export type ThreadDiff = z.infer<typeof ThreadDiff>;

export function diffStats(files: readonly DiffFile[]): DiffStats {
  let added = 0;
  let removed = 0;
  for (const f of files) {
    added += f.added;
    removed += f.removed;
  }
  return { files: files.length, added, removed };
}

/** Lines of hunk text kept per file; the counts always cover the whole file. */
export const MAX_LINES_PER_FILE = 2000;

/**
 * Parses `git diff` output (unified format, `--no-color`, default prefixes). Counts every
 * line, but keeps at most `maxLines` lines of hunk text per file.
 */
export function parseUnifiedDiff(text: string, maxLines = MAX_LINES_PER_FILE): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | null = null;
  let hunk: DiffHunk | null = null;
  let kept = 0;

  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.startsWith("diff --git ")) {
      file = { path: "", oldPath: null, kind: "update", binary: false, added: 0, removed: 0, hunks: [], truncated: false };
      files.push(file);
      hunk = null;
      kept = 0;
      const paths = splitGitPaths(line.slice("diff --git ".length));
      if (paths) {
        file.path = paths[1];
        if (paths[0] !== paths[1]) file.oldPath = paths[0];
      }
      continue;
    }
    if (!file) continue;
    if (!hunk) {
      if (line.startsWith("new file mode")) file.kind = "add";
      else if (line.startsWith("deleted file mode")) file.kind = "delete";
      else if (line.startsWith("rename from ")) {
        file.kind = "rename";
        file.oldPath = unquote(line.slice("rename from ".length));
      } else if (line.startsWith("rename to ")) file.path = unquote(line.slice("rename to ".length));
      else if (line.startsWith("Binary files ") || line === "GIT binary patch") file.binary = true;
      else if (line.startsWith("+++ ") && line !== "+++ /dev/null") file.path = stripPrefix(unquote(headerPath(line)));
      else if (line.startsWith("--- ") && line !== "--- /dev/null" && !file.oldPath) {
        const old = stripPrefix(unquote(headerPath(line)));
        if (file.path && old !== file.path) file.oldPath = old;
      }
    }
    if (line.startsWith("@@")) {
      hunk = { header: line, lines: [] };
      if (kept < maxLines) file.hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;
    const op = line[0];
    if (op === "+" || op === "-" || op === " ") {
      if (op === "+") file.added++;
      else if (op === "-") file.removed++;
      if (kept < maxLines) {
        hunk.lines.push({ op, text: line.slice(1) });
        kept++;
      } else {
        file.truncated = true;
      }
    }
    // "\ No newline at end of file" and blank trailing lines are ignored.
  }
  for (const f of files) if (f.kind === "update" && f.oldPath && f.oldPath !== f.path) f.kind = "rename";
  return files;
}

/** A diff for a file git does not track yet, built from its contents. */
export function addedFileDiff(path: string, content: string | null, maxLines = MAX_LINES_PER_FILE): DiffFile {
  if (content === null) {
    return { path, oldPath: null, kind: "add", binary: true, added: 0, removed: 0, hunks: [], truncated: false };
  }
  const body = content.endsWith("\n") ? content.slice(0, -1) : content;
  const all = body.length === 0 ? [] : body.split("\n");
  const kept = all.slice(0, maxLines).map((text) => ({ op: "+" as const, text: text.replace(/\r$/, "") }));
  return {
    path,
    oldPath: null,
    kind: "add",
    binary: false,
    added: all.length,
    removed: 0,
    hunks: all.length ? [{ header: `@@ -0,0 +1,${all.length} @@`, lines: kept }] : [],
    truncated: all.length > maxLines,
  };
}

/** Splits `a/x b/x` from a `diff --git` line. Handles quoted paths and paths with spaces. */
function splitGitPaths(rest: string): [string, string] | null {
  if (rest.startsWith('"')) {
    const end = closingQuote(rest, 0);
    if (end < 0) return null;
    const a = unquote(rest.slice(0, end + 1));
    const b = unquote(rest.slice(end + 2));
    return [stripPrefix(a), stripPrefix(b)];
  }
  // Unquoted: both halves have the same length when the path did not change.
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest[half] === " ") {
    const a = rest.slice(0, half);
    const b = rest.slice(half + 1);
    if (a.slice(2) === b.slice(2)) return [stripPrefix(a), stripPrefix(b)];
  }
  const at = rest.indexOf(" b/");
  if (at < 0) return null;
  const second = rest.slice(at + 1);
  return [stripPrefix(rest.slice(0, at)), stripPrefix(second.startsWith('"') ? unquote(second) : second)];
}

function closingQuote(s: string, start: number): number {
  for (let i = start + 1; i < s.length; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === '"') return i;
  }
  return -1;
}

/** The path on a `---` or `+++` line. git ends it with a tab when the path holds a space. */
function headerPath(line: string): string {
  const p = line.slice(4);
  return p.endsWith("\t") ? p.slice(0, -1) : p;
}

function stripPrefix(p: string): string {
  return p.startsWith("a/") || p.startsWith("b/") ? p.slice(2) : p;
}

/** Undoes git's C-style quoting (`"dir/caf\303\251.txt"`), decoding octal bytes as UTF-8. */
export function unquote(p: string): string {
  if (!p.startsWith('"') || !p.endsWith('"') || p.length < 2) return p;
  const bytes: number[] = [];
  const inner = p.slice(1, -1);
  const escapes: Record<string, number> = { n: 10, t: 9, r: 13, '"': 34, "\\": 92, a: 7, b: 8, f: 12, v: 11 };
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i] ?? "";
    if (ch !== "\\") {
      for (const b of new TextEncoder().encode(ch)) bytes.push(b);
      continue;
    }
    const next = inner[i + 1] ?? "";
    if (/[0-7]/.test(next)) {
      bytes.push(Number.parseInt(inner.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push(escapes[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}
