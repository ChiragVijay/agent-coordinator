/**
 * The coordinator chat: one conversation per project with an agent that can read the repository
 * and knows the project memory and every thread, but changes nothing itself. What it wants done
 * comes back as suggestions the user clicks. Browser-safe.
 */
import { z } from "zod";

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
  z.object({
    ...base,
    type: z.literal("turn-complete"),
    payload: z.object({ status: z.enum(["completed", "interrupted", "failed"]), error: z.string().nullable() }),
  }),
]);
export type ChatEvent = z.infer<typeof ChatEvent>;

/** Whether the coordinator is answering now, and whether another VS Code window asked it. */
export const ChatState = z.object({ running: z.boolean(), elsewhere: z.boolean() });
export type ChatState = z.infer<typeof ChatState>;

/** Opens the block at the end of a reply that carries the coordinator's suggestions as JSON. */
export const ACTIONS_FENCE = "```coordinator";

/**
 * Splits a reply into what the user reads and its action block. Works on a reply that is still
 * streaming too: the block, or the start of its fence, never shows.
 */
export function splitReply(reply: string): { text: string; actions: string | null } {
  const at = reply.search(/^```coordinator\b/m);
  if (at >= 0) {
    const rest = reply.slice(at + ACTIONS_FENCE.length);
    const end = rest.search(/^```\s*$/m);
    const after = end >= 0 ? rest.slice(end).replace(/^```\s*/, "") : "";
    return { text: [reply.slice(0, at), after].map((s) => s.trim()).filter(Boolean).join("\n\n"), actions: end >= 0 ? rest.slice(0, end).trim() : null };
  }
  const lastLine = reply.slice(reply.lastIndexOf("\n") + 1);
  // An odd number of fences before the last line means a code block is open, which this line closes.
  const inCode = (reply.slice(0, reply.length - lastLine.length).match(/^```/gm)?.length ?? 0) % 2 === 1;
  const partial = lastLine.length > 0 && !inCode && ACTIONS_FENCE.startsWith(lastLine);
  return { text: (partial ? reply.slice(0, reply.length - lastLine.length) : reply).trim(), actions: null };
}
