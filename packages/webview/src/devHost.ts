/**
 * Browser-only stand-in for the extension host, so `pnpm --filter @agent-coordinator/webview dev`
 * shows the sidebar with sample data. Never included in the production bundle.
 */
import type { AppState, HostMessage, Thread, ThreadEvent, ThreadUsage, WebviewMessage } from "@agent-coordinator/core";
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
    usage: null,
    pendingApprovals: [],
    note: null,
    merged: null,
    createdAt: min(600),
    updatedAt: min(2),
    ...extra,
  };
}

const usage: ThreadUsage = {
  lastTurn: { input: 18_400, cachedInput: 12_100, output: 1_350, reasoningOutput: 420, total: 19_750 },
  total: { input: 96_200, cachedInput: 70_400, output: 7_800, reasoningOutput: 2_100, total: 104_000 },
  contextTokens: 19_750,
  contextWindow: 258_000,
};

const state: AppState = {
  project: {
    name: "agent-coordinator",
    storageMode: "extension",
    root: "/home/dev/.vscode/ws",
    worktrees: { path: "/home/dev/code/agent-coordinator.worktrees", label: "../agent-coordinator.worktrees" },
  },
  repo: { ok: true, root: "/home/dev/agent-coordinator", branch: "main" },
  threads: [
    thread("worktree-manager", "Worktree manager", {
      status: "awaiting-approval",
      note: "Wants to run pnpm test",
      pendingApprovals: ["r1"],
      usage,
      updatedAt: min(0),
    }),
    thread("event-log-store", "Event log store", { status: "running", usage, updatedAt: min(2) }),
    thread("memory-page-ui", "Memory page UI", { usage, updatedAt: min(18) }),
    thread("routing-evals", "Routing evals", { status: "paused", updatedAt: min(120) }),
    thread("mcp-spike", "MCP server spike", { agent: "acp:copilot", status: "archived", worktreePath: null, updatedAt: min(1500) }),
  ],
  agents: [
    { agent: "codex", state: "ready", path: "/usr/local/bin/codex", version: "0.74.0", account: "ChatGPT", fix: null, message: "Ready" },
    {
      agent: "acp:copilot",
      state: "coming-later",
      path: null,
      version: null,
      account: null,
      fix: null,
      message: "GitHub Copilot arrives in a later update.",
    },
  ],
  agentsScannedAt: min(3),
  stats: {
    "worktree-manager": { files: 3, added: 48, removed: 6 },
    "memory-page-ui": { files: 5, added: 212, removed: 40 },
  },
  worktreeUsage: {
    count: 4,
    bytes: 1_900_000_000,
    perThread: { "worktree-manager": 480_000_000, "event-log-store": 470_000_000, "memory-page-ui": 490_000_000, "routing-evals": 460_000_000 },
    maxCount: 8,
    maxBytes: 5_000_000_000,
    measuredAt: min(5),
  },
  worktreeSettings: { cleanup: "onMerge", idleDays: 7, deleteMergedBranches: true },
  elsewhere: [],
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
  const e = (ts: string, type: ThreadEvent["type"], payload: unknown) =>
    ({ v: 1, ts, threadId: t.id, type, payload }) as ThreadEvent;
  const list: ThreadEvent[] = [
    e(t.createdAt, "thread-created", t),
    e(min(30), "user-message", { text: "Add a function that lists worktrees, with a test." }),
    e(min(30), "session-started", { sessionId: "019a-sample", resumed: false }),
    e(min(30), "turn-started", { turnId: "turn-1" }),
    e(min(29), "tool-call", {
      itemId: "c1",
      tool: "command",
      title: "rg -n worktree packages/core/src",
      status: "completed",
      exitCode: 0,
      output: "packages/core/src/node/git.ts:42:  async addWorktree(",
      durationMs: 120,
    }),
    e(min(28), "file-change", {
      itemId: "f1",
      status: "completed",
      files: [
        { path: "packages/core/src/node/git.ts", kind: "update", added: 31, removed: 2 },
        { path: "packages/core/test/git.test.ts", kind: "update", added: 17, removed: 4 },
      ],
    }),
    e(min(27), "agent-message", { itemId: "m1", text: "I added `listWorktrees` to the git client and a test for it." }),
    e(min(27), "usage", { turnId: "turn-1", usage }),
    e(min(27), "turn-complete", { turnId: "turn-1", status: "completed", error: null }),
  ];
  if (t.status === "awaiting-approval") {
    list.push(
      e(min(1), "user-message", { text: "Run the tests." }),
      e(min(1), "turn-started", { turnId: "turn-2" }),
      e(min(0), "approval-request", {
        requestId: "r1",
        kind: "command",
        title: "pnpm test",
        cwd: t.worktreePath,
        reason: "Runs the test suite.",
      }),
    );
  }
  return list;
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
