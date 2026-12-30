/**
 * The coordinator chat: one conversation per project, for good, with an agent that can read the
 * repository and knows the project memory and every thread, but changes nothing itself. The work
 * it wants done is started for it, or waits for the user's click. Browser-safe.
 */
import { z } from "zod";
import { Editor, Place, PlanLimit, ThreadUsage } from "./schema";

/** Work the coordinator wants done: started at once, or a card for the user, as the settings say. */
export const Suggestion = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("start-thread"),
    id: z.string(),
    name: z.string(),
    task: z.string(),
    place: Place.default("auto"),
    /** What it builds on: a thread, or another suggestion of the same reply, by id. */
    after: z.string().nullable().default(null),
  }),
  z.object({ type: z.literal("message-thread"), id: z.string(), threadId: z.string(), text: z.string() }),
]);
export type Suggestion = z.infer<typeof Suggestion>;

/** A memory section the coordinator changed, or (`applied: false`) asks to change. */
export const MemoryChange = z.object({
  heading: z.string(),
  applied: z.boolean(),
  /** Set for a change that can be undone, with the section's text on both sides of it. */
  undo: z
    .object({ id: z.string(), /** Null when the section was new. */ before: z.string().nullable(), after: z.string(), by: Editor })
    .nullable()
    .default(null),
});
export type MemoryChange = z.infer<typeof MemoryChange>;

const base = { v: z.literal(1), ts: z.string() };

/** A thread that the coordinator had put to work, and how that ended. */
const FinishedThread = z.object({ id: z.string(), name: z.string(), status: z.enum(["completed", "failed"]) });

/** One line of the chat's append-only log (`chat.jsonl` in the project's store). */
export const ChatEvent = z.discriminatedUnion("type", [
  z.object({
    ...base,
    type: z.literal("session-started"),
    /** `role` tells which instructions the session began with (see ROLE_ID). Null in logs from before it was kept. */
    payload: z.object({ sessionId: z.string(), role: z.string().nullable().default(null) }),
  }),
  /** The user restarted the coordinator: its next session starts from the end of this log. */
  z.object({ ...base, type: z.literal("restarted"), payload: z.object({}) }),
  z.object({ ...base, type: z.literal("user-message"), payload: z.object({ text: z.string() }) }),
  /** Threads the coordinator had put to work are done. It is told, and answers as it does a message. */
  z.object({
    ...base,
    type: z.literal("threads-finished"),
    payload: z.object({
      threads: z.array(FinishedThread).min(1),
    }),
  }),
  z.object({
    ...base,
    type: z.literal("agent-message"),
    payload: z.object({
      itemId: z.string(),
      /** The reply as shown: the action block is already taken out. */
      text: z.string(),
      suggestions: z.array(Suggestion),
      memory: z.array(MemoryChange),
    }),
  }),
  z.object({
    ...base,
    type: z.literal("suggestion-done"),
    payload: z.object({
      suggestionId: z.string(),
      outcome: z.enum(["taken", "dismissed"]),
      /** The thread it started or wrote to, when it was taken. */
      threadId: z.string().nullable(),
      by: Editor.default("user"),
    }),
  }),
  /** The user has had the conversation in front of them up to here, in any window. */
  z.object({ ...base, type: z.literal("seen"), payload: z.object({}) }),
  z.object({ ...base, type: z.literal("memory-undone"), payload: z.object({ changeId: z.string() }) }),
  /** How full the conversation is, as of this answer. */
  z.object({ ...base, type: z.literal("usage"), payload: z.object({ usage: ThreadUsage }) }),
  z.object({
    ...base,
    type: z.literal("turn-complete"),
    payload: z.object({ status: z.enum(["completed", "interrupted", "failed"]), error: z.string().nullable(), limit: PlanLimit.nullish() }),
  }),
  /** The plan's limit had stopped the last turn. It goes on: at the reset, or because the user asked. */
  z.object({ ...base, type: z.literal("resumed"), payload: z.object({ by: z.enum(["app", "user"]) }) }),
  /** Threads that finished while the coordinator could not be told, as the plan had run out. It hears of them later. */
  z.object({ ...base, type: z.literal("news"), payload: z.object({ threads: z.array(FinishedThread) }) }),
  /** Whether that happens by itself, when the user chose it for the turn that was stopped. */
  z.object({ ...base, type: z.literal("auto-resume"), payload: z.object({ on: z.boolean() }) }),
]);
export type ChatEvent = z.infer<typeof ChatEvent>;

/** What a turn is about: the user said something, or work came in. */
export const isAsk = (e: ChatEvent) => e.type === "user-message" || e.type === "threads-finished";
/** These start a turn: something to answer, or going on with that after a limit. A `turn-complete` ends it. */
export const startsTurn = (e: ChatEvent): boolean => isAsk(e) || e.type === "resumed";
/** What the last turn is about, also when it took more than one go. */
export function lastAsk(events: readonly ChatEvent[]): Extract<ChatEvent, { type: "user-message" | "threads-finished" }> | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "user-message" || e.type === "threads-finished") return e;
  }
  return null;
}

/** Whether the coordinator is answering now, and whether another VS Code window asked it. */
export const ChatState = z.object({ running: z.boolean(), elsewhere: z.boolean() });
export type ChatState = z.infer<typeof ChatState>;

/** Opens the block at the end of a reply that carries what the coordinator wants done as JSON. */
export const ACTIONS_FENCE = "```coordinator";

/** A reply taken apart: what the user reads, and the text of its action blocks. */
export interface ReplyParts {
  text: string;
  /** The finished blocks. There should be one at most; a reply with more still shows none of them. */
  blocks: string[];
  /** The start of a block the reply has not closed (yet). */
  open: string | null;
}

/**
 * Splits a reply into what the user reads and its action blocks. Works on a reply that is still
 * streaming too: the block, or the start of its fence, never shows.
 */
export function replyParts(reply: string): ReplyParts {
  const texts: string[] = [];
  const blocks: string[] = [];
  let rest = reply;
  let open: string | null = null;
  for (let at = rest.search(BLOCK_START); at >= 0; at = rest.search(BLOCK_START)) {
    texts.push(rest.slice(0, at));
    const body = rest.slice(at + ACTIONS_FENCE.length);
    const end = body.search(/^```\s*$/m);
    if (end < 0) {
      open = body.trim();
      rest = "";
      break;
    }
    blocks.push(body.slice(0, end).trim());
    rest = body.slice(end).replace(/^```\s*/, "");
  }
  texts.push(withoutFenceStart(rest));
  return { text: texts.map((t) => t.trim()).filter(Boolean).join("\n\n"), blocks, open };
}

const BLOCK_START = /^```coordinator\b/m;

/** Drops a last line that may turn out to open an action block, while the reply still streams. */
function withoutFenceStart(text: string): string {
  const lastLine = text.slice(text.lastIndexOf("\n") + 1);
  if (!lastLine || !ACTIONS_FENCE.startsWith(lastLine)) return text;
  const before = text.slice(0, text.length - lastLine.length);
  // An odd number of fences before the last line means a code block is open, which this line closes.
  const inCode = (before.match(/^```/gm)?.length ?? 0) % 2 === 1;
  return inCode ? text : before;
}
