/**
 * The coordinator chat: one conversation per project with an agent that can read the repository
 * and knows the project memory and every thread, but changes nothing itself. What it wants done
 * comes back as suggestions the user clicks. Browser-safe.
 */
import { z } from "zod";
import { ThreadUsage } from "./schema";

/** Work the coordinator suggests. Nothing happens until the user takes it. */
export const Suggestion = z.discriminatedUnion("type", [
  z.object({ type: z.literal("start-thread"), id: z.string(), name: z.string(), task: z.string() }),
  z.object({ type: z.literal("message-thread"), id: z.string(), threadId: z.string(), text: z.string() }),
]);
export type Suggestion = z.infer<typeof Suggestion>;

/** A memory section the coordinator changed, or (`applied: false`) proposed to change because the user wrote it. */
export const MemoryChange = z.object({ heading: z.string(), applied: z.boolean() });
export type MemoryChange = z.infer<typeof MemoryChange>;

const base = { v: z.literal(1), ts: z.string() };

/** One line of the chat's append-only log (`chat.jsonl` in the project's store). */
export const ChatEvent = z.discriminatedUnion("type", [
  z.object({ ...base, type: z.literal("session-started"), payload: z.object({ sessionId: z.string() }) }),
  z.object({ ...base, type: z.literal("user-message"), payload: z.object({ text: z.string() }) }),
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
    }),
  }),
  /** How full the conversation is, as of this answer. */
  z.object({ ...base, type: z.literal("usage"), payload: z.object({ usage: ThreadUsage }) }),
  z.object({
    ...base,
    type: z.literal("turn-complete"),
    payload: z.object({ status: z.enum(["completed", "interrupted", "failed"]), error: z.string().nullable() }),
  }),
]);
export type ChatEvent = z.infer<typeof ChatEvent>;

/**
 * Whether the coordinator is answering now, and whether another VS Code window asked it. While
 * the chat is empty, `previous` says that there is an earlier one to go back to.
 */
export const ChatState = z.object({ running: z.boolean(), elsewhere: z.boolean(), previous: z.boolean().default(false) });
export type ChatState = z.infer<typeof ChatState>;

/** Opens the block at the end of a reply that carries the coordinator's suggestions as JSON. */
export const ACTIONS_FENCE = "```coordinator";

/** A reply taken apart: what the user reads, and the text of its action blocks. */
export interface ReplyParts {
  text: string;
  /** The finished blocks. There should be one at most; a reply with more still shows none of them. */
  blocks: string[];
  /** The start of a block the reply has not closed (yet). */
  open: string | null;
}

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

/**
 * Splits a reply into what the user reads and its action block. Works on a reply that is still
 * streaming too: the block, or the start of its fence, never shows.
 */
export function splitReply(reply: string): { text: string; actions: string | null } {
  const { text, blocks } = replyParts(reply);
  return { text, actions: blocks[0] ?? null };
}
