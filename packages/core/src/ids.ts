/** Names Windows reserves for devices, so no file or folder can have them (`con`, `nul`, `com1`…). */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/;

/**
 * Turns a task's name into a short, safe id (also used for its branch and worktree folder).
 * It is lowercase ASCII, so it means the same on case-insensitive file systems, and never a
 * name Windows reserves.
 */
export function slugify(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "") // combining accents left over by NFKD: "é" -> "e"
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  if (!slug) return "task";
  return WINDOWS_RESERVED.test(slug) ? `${slug}-task` : slug;
}

/** A name from the task it is given: its first line, cut at a word to stay short. */
export function nameFromTask(task: string): string {
  const line = task.split("\n").find((l) => l.trim())?.trim().replace(/[.:;,\s]+$/, "") ?? "";
  if (line.length <= 50) return line;
  const cut = line.slice(0, 50);
  const space = cut.lastIndexOf(" ");
  return `${(space > 20 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** "1 file", "3 files". */
export function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** What went wrong, in the words of whatever failed. */
export const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
