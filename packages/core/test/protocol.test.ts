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
    expect(ThreadEvent.safeParse({ ...base, type: "agent-message", payload: { itemId: "i1", text: "hi" } }).success).toBe(true);
    expect(ThreadEvent.safeParse({ ...base, type: "agent-message", payload: { text: "hi" } }).success).toBe(false);
  });

  it("reads a thread written by an early version, filling in the new fields", () => {
    const old = {
      id: "a",
      name: "A",
      agent: "codex",
      status: "idle",
      worktreePath: null,
      branch: "ac/a",
      baseBranch: "main",
      agentSessionId: null,
      keptReason: null,
      discarded: false,
      createdAt: "t",
      updatedAt: "t",
    };
    const e = ThreadEvent.parse({ v: 1, ts: "t", threadId: "a", type: "thread-created", payload: old });
    expect(e.type === "thread-created" && e.payload).toMatchObject({ usage: null, note: null, merged: null });
  });

  it("accepts the agent and merge messages from the webview", () => {
    expect(WebviewMessage.safeParse({ type: "sendMessage", id: "a", text: " go " }).success).toBe(true);
    expect(WebviewMessage.safeParse({ type: "sendMessage", id: "a", text: "  " }).success).toBe(false);
    expect(WebviewMessage.safeParse({ type: "respondApproval", id: "a", requestId: "t:1", decision: "allow-always" }).success).toBe(true);
    expect(WebviewMessage.safeParse({ type: "respondApproval", id: "a", requestId: "t:1", decision: "maybe" }).success).toBe(false);
    expect(
      WebviewMessage.safeParse({
        type: "mergeThread",
        id: "a",
        strategy: "rebase",
        message: "m",
        removeWorktree: true,
        deleteBranch: true,
        archive: false,
      }).success,
    ).toBe(false);
  });
});
