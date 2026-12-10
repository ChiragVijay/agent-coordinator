import { describe, expect, it } from "vitest";
import { HostMessage, WebviewMessage } from "../src/protocol";
import { ThreadEvent } from "../src/schema";

describe("protocol", () => {
  it("accepts well-formed webview messages and trims names", () => {
    const m = WebviewMessage.parse({ type: "createThread", name: "  Spike ", agent: "acp:copilot" });
    expect(m).toEqual({ type: "createThread", name: "Spike", agent: "acp:copilot" });
  });

  it("rejects unknown types, empty names and unknown agents", () => {
    expect(WebviewMessage.safeParse({ type: "merge", id: "x" }).success).toBe(false);
    expect(WebviewMessage.safeParse({ type: "createThread", name: "  ", agent: "codex" }).success).toBe(false);
    expect(WebviewMessage.safeParse({ type: "createThread", name: "a", agent: "claude" }).success).toBe(false);
  });

  it("validates host messages", () => {
    expect(HostMessage.safeParse({ type: "busy", busy: true }).success).toBe(true);
    expect(HostMessage.safeParse({ type: "state" }).success).toBe(false);
  });

  it("validates events by type", () => {
    const base = { v: 1, ts: "t", threadId: "a" };
    expect(ThreadEvent.safeParse({ ...base, type: "thread-renamed", payload: { name: "b" } }).success).toBe(true);
    expect(ThreadEvent.safeParse({ ...base, type: "thread-renamed", payload: {} }).success).toBe(false);
    expect(ThreadEvent.safeParse({ ...base, type: "agent-message", payload: { text: "hi" } }).success).toBe(true);
  });
});
