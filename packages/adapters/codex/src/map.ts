/**
 * Turns Codex app-server items into the coordinator's own events. Only the fields used here
 * are typed; everything else in Codex's messages is ignored, so newer Codex versions that add
 * fields keep working.
 */
import { lstatSync, realpathSync } from "node:fs";
import * as path from "node:path";
import type { AgentEvent, FileStat, StepStatus, Tokens, ThreadUsage } from "@agent-coordinator/core";

/** The end of a command's output kept in the log. */
const OUTPUT_TAIL = 4000;

export interface CodexItem {
  type: string;
  id: string;
  text?: string;
  command?: string;
  status?: string;
  exitCode?: number | null;
  aggregatedOutput?: string | null;
  durationMs?: number | null;
  changes?: { path: string; kind: { type: string; move_path?: string | null }; diff: string }[];
  server?: string;
  tool?: string;
  query?: string;
  error?: { message?: string } | null;
}

export interface CodexTokens {
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

export interface CodexTokenUsage {
  total: CodexTokens;
  last: CodexTokens;
  modelContextWindow: number | null;
}

export function stepStatus(status: string | undefined): StepStatus {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "declined":
      return "declined";
    default:
      return "interrupted";
  }
}

/** The event for a finished item, or null for items the thread does not keep (reasoning, echoes). */
export function itemEvent(item: CodexItem, cwd: string): AgentEvent | null {
  switch (item.type) {
    case "agentMessage":
      if (!item.text?.trim()) return null;
      return { type: "agent-message", payload: { itemId: item.id, text: item.text } };
    case "commandExecution":
      return {
        type: "tool-call",
        payload: {
          itemId: item.id,
          tool: "command",
          title: item.command ? script(item.command) : "command",
          status: stepStatus(item.status),
          exitCode: typeof item.exitCode === "number" ? item.exitCode : null,
          output: tail(item.aggregatedOutput ?? ""),
          durationMs: typeof item.durationMs === "number" ? item.durationMs : null,
        },
      };
    case "fileChange":
      return {
        type: "file-change",
        payload: { itemId: item.id, status: stepStatus(item.status), files: (item.changes ?? []).map((c) => fileStat(c, cwd)) },
      };
    case "mcpToolCall":
      return {
        type: "tool-call",
        payload: {
          itemId: item.id,
          tool: "mcp",
          title: [item.server, item.tool].filter(Boolean).join(" · ") || "tool",
          status: stepStatus(item.status),
          exitCode: null,
          output: tail(item.error?.message ?? ""),
          durationMs: typeof item.durationMs === "number" ? item.durationMs : null,
        },
      };
    case "webSearch":
      return {
        type: "tool-call",
        payload: {
          itemId: item.id,
          tool: "web-search",
          title: item.query || "web search",
          status: "completed",
          exitCode: null,
          output: "",
          durationMs: null,
        },
      };
    default:
      return null;
  }
}

/** What the agent is doing while an item runs, for the line under the thread. */
export function itemActivity(item: CodexItem): string | null {
  switch (item.type) {
    case "commandExecution":
      return `Running ${item.command ? script(item.command) : "a command"}`;
    case "fileChange":
      return "Editing files";
    case "reasoning":
      return "Thinking";
    case "mcpToolCall":
      return `Using ${item.tool ?? "a tool"}`;
    case "webSearch":
      return "Searching the web";
    case "agentMessage":
      return "Writing";
    case "contextCompaction":
      return "Shortening the conversation to make room";
    default:
      return null;
  }
}

/**
 * The command as a person would type it. Codex runs every command through the user's shell and
 * reports the whole line, quoted (`/bin/bash -lc 'pnpm test'`); this takes the wrapper off and
 * leaves anything it does not recognise as it came.
 */
export function script(command: string): string {
  const words = shellWords(command);
  if (words?.length !== 3 || !words[2]) return command;
  const shell = /(?:^|[\\/])(?:ba|z|da)?sh(?:\.exe)?$/i.test(words[0] ?? "") && /^-l?c$/.test(words[1] ?? "");
  const powershell = /(?:^|[\\/])(?:pwsh|powershell)(?:\.exe)?$/i.test(words[0] ?? "") && /^-c(?:ommand)?$/i.test(words[1] ?? "");
  return shell || powershell ? words[2] : command;
}

/** Splits a line quoted for a POSIX shell into its words, or null when a quote is left open. */
function shellWords(line: string): string[] | null {
  const words: string[] = [];
  let word: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i] as string;
    if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) return null;
      word = (word ?? "") + line.slice(i + 1, end);
      i = end;
    } else if (c === '"') {
      word ??= "";
      for (i++; line[i] !== '"'; i++) {
        if (i >= line.length) return null;
        if (line[i] === "\\" && /[$`"\\]/.test(line[i + 1] ?? "")) i++;
        word += line[i];
      }
    } else if (c === "\\" && i + 1 < line.length) {
      word = (word ?? "") + line[++i];
    } else if (/\s/.test(c)) {
      if (word !== null) words.push(word);
      word = null;
    } else {
      word = (word ?? "") + c;
    }
  }
  if (word !== null) words.push(word);
  return words;
}

function fileStat(change: NonNullable<CodexItem["changes"]>[number], cwd: string): FileStat {
  let added = 0;
  let removed = 0;
  for (const line of change.diff.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
  }
  const kind = change.kind.type === "add" || change.kind.type === "delete" ? change.kind.type : "update";
  // A new file's diff is often just its contents, where a line can start with "-" or "+".
  if (kind === "add" && !/^@@/m.test(change.diff)) {
    added = change.diff.split("\n").filter((l) => l !== "").length;
    removed = 0;
  }
  return { path: relative(cwd, change.kind.move_path ?? change.path), kind, added, removed };
}

/** A path relative to the worktree, with forward slashes, when it is inside it. */
export function relative(cwd: string, file: string): string {
  const abs = path.resolve(cwd, file);
  const rel = path.relative(cwd, abs);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return file;
  return rel.split(path.sep).join("/");
}

/** Folders in a worktree that Codex keeps read-only: git's data and what steers agents. */
const PROTECTED = new Set([".git", ".codex", ".agents", ".aws"]);

/** True for an edit to the worktree's own files, which needs no question: not outside it, and not a protected folder. */
export function ordinaryEdit(cwd: string, file: string): boolean {
  const top = path.relative(path.resolve(cwd), path.resolve(cwd, file)).split(path.sep)[0] ?? "";
  return insideOnDisk(cwd, file) && !PROTECTED.has(top.toLowerCase());
}

/** True when `file` resolves inside `cwd`. */
export function inside(cwd: string, file: string): boolean {
  const rel = path.relative(path.resolve(cwd), path.resolve(cwd, file));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Like `inside`, but follows symbolic links (and Windows junctions) on the way, so a link in the
 * worktree that points elsewhere does not count as inside. The file itself may not exist yet.
 */
export function insideOnDisk(cwd: string, file: string): boolean {
  if (!inside(cwd, file)) return false;
  const real = realExisting(path.resolve(cwd, file));
  return real !== null && inside(realExisting(path.resolve(cwd)) ?? cwd, real);
}

/** The real path of the nearest part of `p` that exists, with the rest of `p` added back. Null when a link on the way leads nowhere: a write would make what it points to. */
function realExisting(p: string): string | null {
  const rest: string[] = [];
  let cur = p;
  for (;;) {
    try {
      return path.join(realpathSync.native(cur), ...rest.reverse());
    } catch {
      if (lstatSync(cur, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

function tokens(t: CodexTokens): Tokens {
  return {
    input: t.inputTokens,
    cachedInput: t.cachedInputTokens,
    output: t.outputTokens,
    reasoningOutput: t.reasoningOutputTokens,
    total: t.totalTokens,
  };
}

/** Each count in `a` minus the same count in `b`, never below zero. */
function minus(a: CodexTokens, b: CodexTokens): CodexTokens {
  const sub = (x: number, y: number) => Math.max(0, x - y);
  return {
    totalTokens: sub(a.totalTokens, b.totalTokens),
    inputTokens: sub(a.inputTokens, b.inputTokens),
    cachedInputTokens: sub(a.cachedInputTokens, b.cachedInputTokens),
    outputTokens: sub(a.outputTokens, b.outputTokens),
    reasoningOutputTokens: sub(a.reasoningOutputTokens, b.reasoningOutputTokens),
  };
}

/** The running totals as they stood before the latest request. */
export function before(u: CodexTokenUsage): CodexTokens {
  return minus(u.total, u.last);
}

/**
 * The thread's usage after a turn. Codex reports running totals and the last model call;
 * the turn's own share is the total now minus the total when the turn began.
 */
export function usage(u: CodexTokenUsage, before: CodexTokens | null): ThreadUsage {
  const turn = before ? minus(u.total, before) : u.total;
  return {
    lastTurn: tokens(turn),
    total: tokens(u.total),
    // What the last request sent plus what came back is what the context now holds.
    contextTokens: u.last.inputTokens + u.last.outputTokens,
    contextWindow: u.modelContextWindow && u.modelContextWindow > 0 ? u.modelContextWindow : null,
  };
}

function tail(text: string): string {
  return text.length > OUTPUT_TAIL ? `…${text.slice(-OUTPUT_TAIL)}` : text;
}
