/**
 * Browser-only stand-in for the extension host, so `pnpm --filter @agent-coordinator/webview dev`
 * shows the sidebar with sample data. Never included in the production bundle.
 */
import type { AppState, HostMessage, Thread, ThreadEvent, WebviewMessage } from "@agent-coordinator/core";
import { receive, setDevHost } from "./host";

const min = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

function thread(id: string, name: string, extra: Partial<Thread>): Thread {
  return {
    id,
    name,
    agent: "codex",
    status: "idle",
    worktreePath: `/home/dev/code/agent-coordinator.worktrees/${id}`,
    branch: `ac/${id}`,
    baseBranch: "main",
    agentSessionId: null,
    keptReason: null,
    discarded: false,
    createdAt: min(600),
    updatedAt: min(2),
    ...extra,
  };
}

const state: AppState = {
  project: {
    name: "agent-coordinator",
    storageMode: "extension",
    root: "/home/dev/.vscode/ws",
    worktrees: { path: "/home/dev/code/agent-coordinator.worktrees", label: "../agent-coordinator.worktrees" },
  },
  repo: { ok: true, root: "/home/dev/agent-coordinator", branch: "main" },
  threads: [
    thread("worktree-manager", "Worktree manager", { agent: "acp:copilot", status: "awaiting-approval", updatedAt: min(0) }),
    thread("event-log-store", "Event log store", { status: "running", updatedAt: min(2) }),
    thread("memory-page-ui", "Memory page UI", { updatedAt: min(18) }),
    thread("routing-evals", "Routing evals", { status: "paused", updatedAt: min(120) }),
    thread("mcp-spike", "MCP server spike", { agent: "acp:copilot", status: "archived", worktreePath: null, updatedAt: min(1500) }),
  ],
  summaries: { "event-log-store": "- Append and fsync done; restart test next" },
  memory: {
    preamble: "# Project memory",
    sections: [
      { heading: "Goals", body: "- Run several agent threads on one repo without losing the plot\n- No backend, accounts or cloud sync", updatedBy: "user", updatedAt: min(60) },
      { heading: "Decisions", body: "- JSONL event logs and Markdown memory, no database\n- One git worktree per thread", updatedBy: "user", updatedAt: min(180) },
      { heading: "Conventions", body: "", updatedBy: "coordinator", updatedAt: min(240) },
      { heading: "Open questions", body: "- MIT or Apache-2.0?\n- May the coordinator start turns itself?", updatedBy: "coordinator", updatedAt: min(4) },
    ],
    proposals: [
      {
        id: "p-1",
        heading: "Decisions",
        before: "- JSONL event logs and Markdown memory, no database\n- One git worktree per thread",
        after: "- JSONL event logs and Markdown memory, no database\n- One git worktree per thread, in a folder next to the repo",
        by: "coordinator",
        createdAt: min(4),
      },
    ],
  },
};

function events(t: Thread): ThreadEvent[] {
  return [
    { v: 1, ts: t.createdAt, threadId: t.id, type: "thread-created", payload: t },
    { v: 1, ts: min(30), threadId: t.id, type: "thread-renamed", payload: { name: t.name } },
  ];
}

function emit(msg: HostMessage) {
  setTimeout(() => receive(msg), 30);
}

export function installDevHost(): void {
  const params = new URLSearchParams(location.search);
  if (params.get("empty")) {
    state.threads = [];
    state.memory.proposals = [];
  }
  setDevHost((msg: WebviewMessage) => {
    switch (msg.type) {
      case "ready":
      case "refresh":
        emit({ type: "state", state });
        if (params.get("view")) emit({ type: "navigate", view: params.get("view") as "memory" });
        if (params.get("thread")) emit({ type: "openThread", id: params.get("thread")! });
        return;
      case "loadEvents": {
        const t = state.threads.find((x) => x.id === msg.id);
        if (t) emit({ type: "events", threadId: t.id, events: events(t), skipped: 0 });
        return;
      }
      default:
        emit({ type: "error", message: `Dev preview: "${msg.type}" does nothing here.` });
    }
  });
}
