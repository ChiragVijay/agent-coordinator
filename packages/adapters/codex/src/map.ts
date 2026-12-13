/**
 * Turns Codex app-server items into the coordinator's own events. Only the fields used here
 * are typed; everything else in Codex's messages is ignored, so newer Codex versions that add
 * fields keep working.
 */
import { realpathSync } from "node:fs";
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
          title: item.command ?? "command",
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
          output: "",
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
      return `Running ${item.command ?? "a command"}`;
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
    default:
      return null;
  }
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
  return inside(realExisting(path.resolve(cwd)), realExisting(path.resolve(cwd, file)));
}

/** The real path of the nearest part of `p` that exists, with the rest of `p` added back. */
function realExisting(p: string): string {
  const rest: string[] = [];
  let cur = p;
  for (;;) {
    try {
      return path.join(realpathSync.native(cur), ...rest.reverse());
    } catch {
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

/**
 * The thread's usage after a turn. Codex reports running totals and the last model call;
 * the turn's own share is the total now minus the total when the turn began.
 */
/** The running totals as they stood before the latest request. */
export function before(u: CodexTokenUsage): CodexTokens {
  const minus = (a: number, b: number) => Math.max(0, a - b);
  return {
    totalTokens: minus(u.total.totalTokens, u.last.totalTokens),
    inputTokens: minus(u.total.inputTokens, u.last.inputTokens),
    cachedInputTokens: minus(u.total.cachedInputTokens, u.last.cachedInputTokens),
    outputTokens: minus(u.total.outputTokens, u.last.outputTokens),
    reasoningOutputTokens: minus(u.total.reasoningOutputTokens, u.last.reasoningOutputTokens),
  };
}

export function usage(u: CodexTokenUsage, before: CodexTokens | null): ThreadUsage {
  const b = before ?? { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 };
  const turn: CodexTokens = {
    totalTokens: Math.max(0, u.total.totalTokens - b.totalTokens),
    inputTokens: Math.max(0, u.total.inputTokens - b.inputTokens),
    cachedInputTokens: Math.max(0, u.total.cachedInputTokens - b.cachedInputTokens),
    outputTokens: Math.max(0, u.total.outputTokens - b.outputTokens),
    reasoningOutputTokens: Math.max(0, u.total.reasoningOutputTokens - b.reasoningOutputTokens),
  };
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
