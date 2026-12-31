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

/** Several messages as one, without those that are not there. */
export const joined = (...texts: (string | null | undefined)[]): string => texts.filter(Boolean).join("\n\n");

/** What a line can end with that a name does without. */
const ENDING = /[.:;,\s]+$/;

/** A name from the task it is given: its first line, cut at a word to stay short. */
export function nameFromTask(task: string): string {
  const line = task.split("\n").find((l) => l.trim())?.trim().replace(ENDING, "") ?? "";
  if (line.length <= 50) return line;
  const cut = line.slice(0, 50);
  const space = cut.lastIndexOf(" ");
  return `${(space > 20 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** The longest commit message that a merge takes. */
export const MAX_COMMIT_MESSAGE = 10_000;

/** What a task's work is committed with: its name, and under it what was asked for, where the name does not say all of it. */
export function commitMessage(name: string, task: string): string {
  const text = task.replace(/\r\n?/g, "\n").trim();
  const [first = "", ...rest] = text.split("\n");
  // A short first line is the name already.
  const body = first.replace(ENDING, "") === name ? rest.join("\n").trim() : text;
  if (!body) return name;
  const message = `${name}\n\n${body}`;
  return message.length > MAX_COMMIT_MESSAGE ? `${message.slice(0, MAX_COMMIT_MESSAGE - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}…` : message;
}

/** "1 file", "3 files". */
export function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** What went wrong, in the words of whatever failed. */
export const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
