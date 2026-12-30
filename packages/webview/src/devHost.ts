/**
 * Browser-only stand-in for the extension host, so `pnpm --filter @agent-coordinator/webview dev`
 * shows every screen and state with sample data, and the smoke test can render them. It answers
 * every message and plays whole turns, but nothing leaves the page. Never in the production bundle.
 *
 * URL parameters (combine freely):
 *   view=chat|threads|memory|new-thread|settings|cleanup   the screen to open (chat is Home, threads are tasks)
 *   thread=<id>                     a thread: worktree-manager (waits for an approval),
 *                                   event-log-store (working), memory-page-ui (ready to review),
 *                                   routing-evals (done), crash-on-start (stopped by an error),
 *                                   store-docs (queued behind memory-page-ui), diff-libraries (reading),
 *                                   unsafe-writes (read-only, done),
 *                                   mcp-spike (merged), old-sketch (archived, worktree kept),
 *                                   long (3,000 events; only with threads=long)
 *   queue=next                      the coordinator has a message for event-log-store, which is working
 *   approval=edit|network|tool      what worktree-manager waits for, instead of a command
 *   review=1                        with thread=: its changes instead of its conversation
 *   chat=empty|busy|elsewhere|failed|stopped|refused|long|many|news   (news: a task finished; many: five suggestions; refused: every ask ends in an error)
 *   codex=missing|outdated|signed-out|broken|scanning     "Check again" fixes it
 *   repo=none|closed|empty          a folder without git, no folder, or no commit yet; the page's button fixes it
 *   threads=none|many|elsewhere|long
 *   start=ask                       the coordinator asks before it starts tasks
 *   setup=running|failed|asks       where setting up the copy of routing-evals stands
 *   setup=saved                     there is a setup already, so none is offered with threads=none
 *   create=refused                  Start ends in an error
 *   merge=blocked|conflict          checks that fail
 *   merge=fails|refused             a merge that stops at a conflict, or that a commit hook refuses
 *   merge=failed                    a hook has refused memory-page-ui already
 *   merge=slow|running              a merge that takes 8 seconds, or one that memory-page-ui is in the middle of
 *   usage=high                      conversations that are well filled
 *   plan=out                        the Codex plan has run out: diff-libraries and Home are paused, store-docs waits
 *   plan=wait|unknown               the same, but nothing goes on by itself, or nobody knows when there is more
 *   plan=high|key|failed            the usage on the settings page: nearly used up, an API key, or not to be had
 *   cleanup=none                    nothing to clean up
 *   theme=light|hc|hc-light         VS Code's Light Modern or high contrast colors
 *   look=nord                       one of the sidebar's own themes
 *   empty=1                         a new project: threads=none, chat=empty and empty memory
 */
import {
  type AppState,
  DEFAULT_SETTINGS,
  Theme,
  applyEvent,
  type ApprovalDecision,
  type ChatEvent,
  type CleanupCandidate,
  commitMessage,
  diffStats,
  hasCopy,
  type HostMessage,
  type MemoryChange,
  type MergeCheck,
  type MergeFailure,
  NO_SETUP,
  nameFromTask,
  parseUnifiedDiff,
  replay,
  slugify,
  replyParts,
  type Place,
  type Setup,
  type Suggestion,
  type Thread,
  type ThreadDiff,
  type ThreadEvent,
  type ThreadUsage,
  TAKEN_BACK,
  type WebviewMessage,
} from "@agent-coordinator/core";
import { receive, setDevHost } from "./host";
import type { Screen } from "./screen";
import { useStore } from "./store";

type NewEvent = { [K in ThreadEvent["type"]]: { type: K; payload: Extract<ThreadEvent, { type: K }>["payload"] } }[ThreadEvent["type"]];
type NewChat = { [K in ChatEvent["type"]]: { type: K; payload: Extract<ChatEvent, { type: K }>["payload"] } }[ChatEvent["type"]];

const min = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Starts answering the webview's messages with sample data. */
export function installDevHost(search = location.search): void {
  const params = new URLSearchParams(search);
  const is = (key: string, value: string) => params.get(key) === value || (params.get("empty") === "1" && EMPTY[key] === value);
  const logs = sampleThreads(is);
  const diffs = new Map<string, ThreadDiff>(DIFFS.map(([id, text]) => [id, { base: "4f1c2aa", files: parseUnifiedDiff(text) }]));
  const chat = sampleChat(is);
  const state = sampleState(is, logs, diffs);
  let setup: Setup = is("setup", "saved") ? SUGGESTED : NO_SETUP;
  let answered = is("setup", "saved");
  /** Bumped to stop a turn that is being played. */
  const runs = new Map<string, number>();
  let answers = 0;
  let items = 0;
  /** The coordinator's reply so far and what it is doing, for a view that opens in the middle of it. */
  const now: { itemId: string; text: string; doing: string | null } = { itemId: "", text: "", doing: null };

  const theme = params.get("theme") ?? "dark";
  document.body.className = { light: "vscode-light", hc: "vscode-high-contrast", "hc-light": "vscode-high-contrast-light vscode-high-contrast" }[theme] ?? "vscode-dark";
  document.documentElement.dataset.theme = theme;

  const post = (msg: HostMessage) => {
    const copy = structuredClone(msg);
    setTimeout(() => receive(copy), 10);
  };
  const push = () => post({ type: "state", state });
  const fail = (message: string) => post({ type: "error", message });
  const thread = (id: string) => state.threads.find((t) => t.id === id)!;

  const record = (id: string, ...events: NewEvent[]) => {
    if (events.some((e) => e.type === "user-message" || (e.type === "status-changed" && e.payload.status === "archived"))) delete state.mergeFailed[id];
    const stamped = events.map((e) => ({ v: 1, ts: min(0), threadId: id, ...e }) as ThreadEvent);
    logs.set(id, [...(logs.get(id) ?? []), ...stamped]);
    state.threads = state.threads.map((t) => (t.id === id ? stamped.reduce((x, e) => applyEvent(x, e) ?? x, t) : t));
    post({ type: "appendEvents", threadId: id, events: stamped });
    push();
  };
  const doing = (activity: string | null) => post({ type: "chatActivity", text: (now.doing = activity) });
  const reply = (itemId: string, text: string) => {
    Object.assign(now, { itemId, text: now.text + text });
    post({ type: "chatDelta", itemId, text });
  };
  const say = (...events: NewChat[]) => {
    const stamped = events.map((e) => ({ v: 1, ts: min(0), ...e }) as ChatEvent);
    chat.push(...stamped);
    post({ type: "appendChat", events: stamped });
  };
  const countDiff = (id: string) => {
    const diff = diffs.get(id);
    if (diff?.files.length) state.stats[id] = diffStats(diff.files);
    else delete state.stats[id];
  };

  /** Streams text in small pieces; false when the turn was stopped meanwhile. */
  const stream = async (text: string, alive: () => boolean, piece: (part: string) => void) => {
    for (const part of text.match(/[\s\S]{1,9}/g) ?? []) {
      await wait(25);
      if (!alive()) return false;
      piece(part);
    }
    return true;
  };

  /** What an agent is doing right now. */
  const active = (threadId: string, text: string | null) => post({ type: "activity", threadId, text });

  /** Plays a thread's turn up to its approval; `finish` plays the rest. */
  const work = async (id: string, text: string, by: "user" | "coordinator" = "user") => {
    const run = (runs.get(id) ?? 0) + 1;
    runs.set(id, run);
    const alive = () => runs.get(id) === run;
    const turnId = `turn-${run}`;
    record(id, { type: "user-message", payload: { text, by } });
    if (!thread(id).agentSessionId) {
      active(id, "Starting Codex");
      await wait(600);
      if (!alive()) return;
      record(id, { type: "session-started", payload: { sessionId: `019a-${id}`, resumed: false } });
    }
    record(id, { type: "turn-started", payload: { turnId } });
    active(id, "Reading the code");
    await wait(500);
    const itemId = `m${++items}`;
    const reply = "I'll make the change first, then run the tests.";
    if (!(await stream(reply, alive, (t) => post({ type: "delta", threadId: id, itemId, text: t })))) return;
    diffs.set(id, diffs.get(id) ?? { base: "4f1c2aa", files: parseUnifiedDiff(SMALL_DIFF) });
    countDiff(id);
    active(id, "Running pnpm test");
    record(
      id,
      { type: "agent-message", payload: { itemId, text: reply } },
      { type: "file-change", payload: { itemId: `f${items}`, status: "completed", files: [{ path: "packages/core/src/node/store.ts", kind: "update", added: 6, removed: 2 }] } },
      { type: "approval-request", payload: { requestId: `r${++items}`, kind: "command", title: "pnpm test", cwd: null, reason: "Runs the test suite." } },
    );
  };
  const finish = async (id: string, decision: ApprovalDecision) => {
    const run = runs.get(id) ?? 0;
    const alive = () => (runs.get(id) ?? 0) === run;
    if (decision !== "deny") {
      active(id, "Running pnpm test");
      await wait(700);
      if (!alive()) return;
      record(id, { type: "tool-call", payload: { itemId: `c${++items}`, tool: "command", title: "pnpm test", status: "completed", exitCode: 0, output: "Tests  142 passed (142)", durationMs: 4200 } });
    }
    const itemId = `m${++items}`;
    const reply = decision === "deny" ? "Fine, I left the tests alone. The change is in place." : "All 142 tests pass. The change is ready for you to review.";
    if (!(await stream(reply, alive, (t) => post({ type: "delta", threadId: id, itemId, text: t })))) return;
    active(id, null);
    record(
      id,
      { type: "agent-message", payload: { itemId, text: reply } },
      { type: "usage", payload: { turnId: "turn", usage: USAGE } },
      { type: "turn-complete", payload: { turnId: "turn", status: "completed", error: null } },
    );
    const { askedBy, name } = thread(id);
    if (askedBy === "coordinator") await report(id, name);
  };
  /** The coordinator hears that a task it gave out is done, and says so. */
  const report = async (id: string, name: string) => {
    const run = ++answers;
    state.chat = { running: true, elsewhere: false };
    say({ type: "threads-finished", payload: { threads: [{ id, name, status: "completed" }] } });
    push();
    await wait(900);
    if (run !== answers) return;
    const itemId = `a${++items}`;
    if (!(await stream(REPORT, () => run === answers, (t) => reply(itemId, t)))) return;
    now.text = "";
    say({ type: "agent-message", payload: { itemId, text: REPORT, suggestions: [], memory: [remember("Decisions", "- Every write to disk is atomic")] } });
    end("completed");
  };
  /** Adds a line to a memory section, as the coordinator does by itself. */
  const remember = (heading: string, line: string): MemoryChange => {
    const s = section(heading);
    const before = s?.body ?? "";
    const after = [before, line].filter(Boolean).join("\n");
    if (s) Object.assign(s, { body: after, updatedAt: min(0) });
    return { heading, applied: true, undo: { id: `u${++items}`, before, after, by: s?.updatedBy ?? "coordinator" } };
  };
  const create = (name: string, place: Place = "auto") => {
    let id = slugify(name);
    for (let n = 2; logs.has(id); n++) id = `${slugify(name)}-${n}`;
    logs.set(id, [created(id, name, 0, place)]);
    state.threads = [replay(logs.get(id)!)!, ...state.threads];
    if (state.worktreeUsage && hasCopy({ place })) state.worktreeUsage.count++;
    active(id, "Starting Codex");
    push();
    return id;
  };

  /** Plays the coordinator's answer to one message. */
  const answer = async (text: string) => {
    const run = ++answers;
    const alive = () => run === answers;
    state.chat = { running: true, elsewhere: false };
    say({ type: "user-message", payload: { text } });
    push();
    doing("Reading the project memory");
    await wait(500);
    if (!alive()) return;
    doing("Reading packages/core/src/node/store.ts");
    await wait(700);
    if (!alive()) return;
    if (/\bfail\b/i.test(text)) return end("failed", "Codex reached its usage limit. It resets at 14:00.");
    doing(null);
    const itemId = `a${++items}`;
    const suggestion: Suggestion = { type: "start-thread", place: "auto", after: null, id: `s${items}`, name: "Restart test", task: "Add a test that kills the event log halfway through an append, opens it again, and checks that every whole line is still there and the torn one is skipped." };
    const raw = `${ANSWER}\n\n\`\`\`coordinator\n${JSON.stringify({ do: [{ type: "start-task", name: suggestion.name, task: suggestion.task }], memory: [{ heading: "Open questions" }] }, null, 2)}\n\`\`\`\n`;
    if (!(await stream(raw, alive, (t) => reply(itemId, t)))) return;
    now.text = "";
    say({ type: "agent-message", payload: { itemId, text: replyParts(raw).text, suggestions: [suggestion], memory: [remember("Open questions", "- Does anything else write to disk in two steps?")] } });
    if (state.settings.startTasks && state.repo.ok && !state.repo.empty) await take(suggestion.id, true, "coordinator");
    say({ type: "usage", payload: { usage: USAGE } });
    end("completed");
  };
  const end = (status: "completed" | "interrupted" | "failed", error: string | null = null) => {
    answers++;
    now.text = "";
    state.chat = { running: false, elsewhere: false };
    doing(null);
    say({ type: "turn-complete", payload: { status, error } });
    push();
  };
  const take = async (id: string, taken: boolean, by: "user" | "coordinator" = "user") => {
    const s = chat.flatMap((e) => (e.type === "agent-message" ? e.payload.suggestions : [])).find((x) => x.id === id);
    if (!s) return fail("That suggestion is no longer there.");
    let threadId: string | null = null;
    if (taken) {
      if (by === "user") await wait(500);
      if (is("create", "refused")) return fail(REFUSED);
      threadId = s.type === "start-thread" ? create(s.name, s.place) : s.threadId;
    }
    say({ type: "suggestion-done", payload: { suggestionId: id, outcome: taken ? "taken" : "dismissed", threadId, by } });
    if (threadId) void work(threadId, s.type === "start-thread" ? s.task : s.text, "coordinator");
  };

  const section = (heading: string) => state.memory.sections.find((s) => s.heading === heading);
  const candidates = (): CleanupCandidate[] =>
    is("cleanup", "none")
      ? []
      : state.threads
          .filter((t) => t.worktreePath && (t.merged || t.status === "archived" || t.id === "routing-evals"))
          .map((t) => ({
            threadId: t.id,
            name: t.name,
            bytes: state.worktreeUsage?.perThread[t.id] ?? null,
            reason: t.merged ? "Merged 2 days ago" : t.status === "archived" ? "Archived, branch kept" : "Idle 9 days",
            keptBecause: t.keptReason ? "2 uncommitted files" : null,
          }));

  /** The plan has reset, or the user wants to try. */
  const goOn = async (id: string) => {
    const run = (runs.get(id) ?? 0) + 1;
    runs.set(id, run);
    record(id, { type: "resumed", payload: { by: "user" } }, { type: "turn-started", payload: { turnId: `turn-${run}` } });
    state.hold = null;
    await finish(id, "allow");
  };

  setDevHost((msg: WebviewMessage) => {
    void handle(msg).catch((err: unknown) => fail(String(err)));
  });

  async function handle(msg: WebviewMessage): Promise<void> {
    switch (msg.type) {
      case "ready": {
        push();
        const screen = startScreen(params);
        if (screen) useStore.getState().go(screen);
        const working = state.threads.find((t) => t.id === "event-log-store");
        if (working) active(working.id, "Running pnpm test");
        if (is("setup", "running") && state.threads.length) active("routing-evals", "Setting up");
        return;
      }
      case "refresh":
        return push();
      case "loadEvents": {
        const events = logs.get(msg.id);
        return events ? post({ type: "events", threadId: msg.id, events, skipped: 0 }) : fail(`There is no thread ${msg.id}.`);
      }
      case "createThread": {
        const name = msg.name ?? nameFromTask(msg.task ?? "New task");
        post({ type: "busy", busy: true, label: "Creating the task…" });
        await wait(700);
        if (is("create", "refused")) fail(REFUSED);
        else {
          const id = create(name, msg.place);
          if (msg.model) record(id, { type: "model-changed", payload: { model: msg.model } });
          post({ type: "openThread", id });
          if (msg.task) void work(id, msg.task);
        }
        return post({ type: "busy", busy: false });
      }
      case "setThreadModel":
        return record(msg.id, { type: "model-changed", payload: { model: msg.model } });
      case "loadSetup":
        return post({ type: "setup", setup, suggested: SUGGESTED, answered });
      case "saveSetup": {
        const missing = msg.setup.files?.find((f) => !SUGGESTED.files.includes(f));
        if (missing) return fail(`There is no ${missing} in this project.`);
        setup = { ...setup, ...(msg.setup as Partial<Setup>) };
        answered = true;
        return post({ type: "setup", setup, suggested: SUGGESTED, answered });
      }
      case "showSetup":
        return;
      case "startThread":
        if (thread(msg.id).setup) {
          if (!msg.setup) return;
          const skip = msg.setup === "skip";
          active(msg.id, "Setting up");
          if (!skip) record(msg.id, { type: "setup", payload: { result: "due", note: null } });
          await wait(skip ? 0 : 900);
          if (!skip && thread(msg.id).setup !== "due") return;
          record(msg.id, { type: "setup", payload: { result: skip ? "skipped" : "done", note: null } });
        }
        return work(msg.id, thread(msg.id).queued?.text ?? "", thread(msg.id).queued?.by);
      case "takeBack": {
        const { queued, setup: waits } = thread(msg.id);
        if (!queued) return fail("This message was not taken back. If it still waits, try again.");
        record(msg.id, { type: "queued", payload: TAKEN_BACK(msg.id, queued.by) }, ...(waits ? [{ type: "setup", payload: { result: "due", note: null } } as const] : []));
        return post({ type: "takenBack", threadId: msg.id, text: queued.text });
      }
      case "saveSettings":
        state.settings = { ...state.settings, ...(msg.settings as Partial<AppState["settings"]>) };
        return push();
      case "restartCoordinator":
        await wait(300);
        answers++;
        state.chat = { running: false, elsewhere: false };
        say({ type: "restarted", payload: {} });
        return push();
      case "undoMemory": {
        const change = chat.flatMap((e) => (e.type === "agent-message" ? e.payload.memory : [])).find((c) => c.undo?.id === msg.id);
        const s = change && section(change.heading);
        if (change?.undo && s) Object.assign(s, { body: change.undo.before ?? "", updatedBy: change.undo.by });
        say({ type: "memory-undone", payload: { changeId: msg.id } });
        return push();
      }
      case "switchStorage":
        if (state.project) state.project.storageMode = state.project.storageMode === "repo" ? "extension" : "repo";
        return push();
      case "renameThread":
        return record(msg.id, { type: "thread-renamed", payload: { name: msg.name } });
      case "markDone":
        await wait(100);
        return record(msg.id, { type: "marked-done", payload: { done: msg.done } });
      case "archiveThread":
      case "discardThread": {
        const t = thread(msg.id);
        if (t.status !== "idle" && t.status !== "archived") return fail(`${t.name} is working. Stop its turn before archiving it.`);
        const discarded = msg.type === "discardThread";
        if (discarded && !t.worktreePath && !t.branch) return fail("There is nothing left to discard: this task's copy and branch are gone already.");
        if (discarded) diffs.delete(msg.id);
        countDiff(msg.id);
        return record(
          msg.id,
          ...(t.status === "archived" ? [] : [{ type: "status-changed", payload: { status: "archived" } } as const]),
          { type: "worktree-removed", payload: { branchDeleted: discarded, discarded } },
        );
      }
      case "restoreThread":
        await wait(500);
        return record(
          msg.id,
          { type: "worktree-restored", payload: { worktreePath: `${WORKTREES}/${msg.id}`, setup: null } },
          { type: "status-changed", payload: { status: "idle" } },
        );
      case "sendMessage":
        return work(msg.id, msg.text);
      case "fixConflicts":
        return work(msg.id, "main has been merged into this task, and these files have conflicts:\n\n- packages/core/src/node/store.ts");
      case "interruptTurn":
        if (thread(msg.id).setup) {
          active(msg.id, null);
          return record(msg.id, { type: "setup", payload: { result: "failed", note: "Setup was stopped." } });
        }
        runs.set(msg.id, (runs.get(msg.id) ?? 0) + 1);
        active(msg.id, null);
        return record(msg.id, { type: "turn-complete", payload: { turnId: "turn", status: "interrupted", error: null } });
      case "respondApproval":
        record(msg.id, { type: "approval-decision", payload: { requestId: msg.requestId, decision: msg.decision } });
        return finish(msg.id, msg.decision);
      case "restartSession":
        active(msg.id, "Restarting Codex");
        await wait(700);
        active(msg.id, null);
        return record(msg.id, { type: "session-started", payload: { sessionId: "019a-again", resumed: true } });
      case "loadDiff":
        await wait(150);
        return post({ type: "diff", threadId: msg.id, diff: diffs.get(msg.id) ?? null, error: null });
      case "mergePreflight": {
        await wait(400);
        const asked = logs.get(msg.id)?.find((e) => e.type === "user-message");
        return post({ type: "mergePreflight", threadId: msg.id, checks: checks(is), message: commitMessage(thread(msg.id).name, asked?.type === "user-message" ? asked.payload.text : "") });
      }
      case "mergeThread": {
        state.merging = [msg.id];
        if (thread(msg.id).markedDone) record(msg.id, { type: "marked-done", payload: { done: false } });
        delete state.mergeFailed[msg.id];
        push();
        await wait(is("merge", "slow") ? 8000 : 700);
        state.merging = [];
        // The host says that it is over after it has said how it went.
        setTimeout(push);
        if (is("merge", "fails") || is("merge", "refused")) {
          const result = is("merge", "fails") ? CONFLICT : HOOK_REFUSED;
          state.mergeFailed[msg.id] = result;
          return post({ type: "mergeResult", threadId: msg.id, result });
        }
        const files = state.stats[msg.id]?.files ?? 0;
        const events: NewEvent[] = [{ type: "merged", payload: { commit: "9c3f1d2e77", into: "main", strategy: msg.strategy, files, tip: "77aa01b" } }];
        const { tidy } = msg;
        if (tidy) {
          events.push({ type: "worktree-removed", payload: { branchDeleted: true, discarded: false, reason: "merged" } }, { type: "status-changed", payload: { status: "archived" } });
          diffs.delete(msg.id);
        }
        countDiff(msg.id);
        record(msg.id, ...events);
        const result = { ok: true as const, commit: "9c3f1d2e77", strategy: msg.strategy, into: "main", worktreeRemoved: tidy, branchDeleted: tidy, archived: tidy };
        return post({ type: "mergeResult", threadId: msg.id, result });
      }
      case "listCleanup":
        await wait(150);
        return post({ type: "cleanup", candidates: candidates() });
      case "cleanUp":
        await wait(600);
        for (const id of msg.ids) {
          if (state.worktreeUsage) {
            state.worktreeUsage.count--;
            state.worktreeUsage.bytes = (state.worktreeUsage.bytes ?? 0) - (state.worktreeUsage.perThread[id] ?? 0);
          }
          record(id, { type: "worktree-removed", payload: { branchDeleted: false, discarded: false } });
        }
        return post({ type: "cleanup", candidates: candidates() });
      case "saveSection": {
        const s = section(msg.heading);
        // A heading in the text starts a section of its own, as in the file; it is not shown here.
        if (s) Object.assign(s, { body: (msg.body.split(/^## /m)[0] ?? "").trim(), updatedBy: "user", updatedAt: min(0) });
        return push();
      }
      case "addSection":
        if (section(msg.heading)) return fail(`There is already a section called ${msg.heading}.`);
        state.memory.sections.push({ heading: msg.heading, body: "", updatedBy: "user", updatedAt: min(0) });
        return push();
      case "acceptProposal":
      case "dismissProposal": {
        const p = state.memory.proposals.find((x) => x.id === msg.id);
        const s = p && section(p.heading);
        if (msg.type === "acceptProposal" && s) Object.assign(s, { body: p.after, updatedAt: min(0) });
        state.memory.proposals = state.memory.proposals.filter((x) => x.id !== msg.id);
        return push();
      }
      case "rescanAgents":
        await wait(600);
        state.agents = [CODEX];
        state.agentsScannedAt = min(0);
        return push();
      case "loadChat":
        post({ type: "chat", events: chat });
        if (is("chat", "busy") && !chat.length) {
          state.chat = { running: true, elsewhere: false };
          say({ type: "user-message", payload: { text: "What should I pick up next?" } });
          reply("a0", ANSWER.slice(0, 180));
          doing("Reading packages/core/src/node/store.ts");
          push();
        } else {
          if (now.text) post({ type: "chatDelta", itemId: now.itemId, text: now.text });
          doing(now.doing);
        }
        return;
      case "askCoordinator":
        if (is("chat", "refused")) return fail("The coordinator was stopped while it was starting.");
        while (state.chat.running) await wait(100);
        return answer(msg.text);
      case "stopCoordinator":
        return end("interrupted");
      case "takeSuggestion":
        return take(msg.id, true);
      case "dismissSuggestion":
        return take(msg.id, false);
      case "resumeThread":
        return goOn(msg.id);
      case "setAutoResume":
        return record(msg.id, { type: "auto-resume", payload: { on: msg.on } });
      case "resumeCoordinator":
        state.hold = null;
        say({ type: "resumed", payload: { by: "user" } });
        state.chat = { running: true, elsewhere: false };
        push();
        await wait(700);
        say({ type: "agent-message", payload: { itemId: `a${++items}`, text: ANSWER, suggestions: [], memory: [] } });
        return end("completed");
      case "setCoordinatorResume":
        return say({ type: "auto-resume", payload: { on: msg.on } });
      case "loadUsage":
        await wait(300);
        state.usage = usageNow(is);
        return push();
      case "openFolder":
      case "initRepository":
      case "openSourceControl":
        Object.assign(state, sampleState((key, value) => key !== "repo" && is(key, value), logs, diffs));
        return push();
      case "openWorktree":
      case "openDiffFile":
      case "openDiff":
      case "openMemoryFile":
      case "chooseWorktreeFolder":
      case "openLogs":
      case "showsChat":
        console.info("Dev preview: VS Code would answer", msg);
        return;
      default:
        msg satisfies never;
    }
  }
}

const EMPTY: Record<string, string> = { threads: "none", chat: "empty", memory: "empty" };
const WORKTREES = "/home/dev/code/agent-coordinator.worktrees";
const REFUSED = "This repository has no commits yet. Make a first commit, then start a task.";

function startScreen(params: URLSearchParams): Screen | null {
  const id = params.get("thread");
  if (id) return { at: params.get("review") ? "review" : "thread", id };
  const view = params.get("view") as "chat" | null;
  return view && { at: view };
}

const USAGE: ThreadUsage = {
  lastTurn: { input: 18_400, cachedInput: 12_100, output: 1_350, reasoningOutput: 420, total: 19_750 },
  total: { input: 96_200, cachedInput: 70_400, output: 7_800, reasoningOutput: 2_100, total: 104_000 },
  contextTokens: 19_750,
  contextWindow: 258_000,
};

const CODEX: AppState["agents"][number] = {
  agent: "codex",
  state: "ready",
  path: "/usr/local/bin/codex",
  version: "0.180.0",
  account: "ChatGPT",
  fix: null,
  message: null,
  models: {
    models: [
      { id: "gpt-6.3-astra", name: "GPT-6.3-Astra", description: "Our most capable and intuitive model.", efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"], defaultEffort: "low" },
      { id: "gpt-6.2-sol", name: "GPT-6.2-Sol", description: "Fast, go-to model for coding and everyday work.", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "low" },
      ...["GPT-6.2-Astra", "GPT-6.1-Terra", "GPT-6.1-Sol", "GPT-6-Astra", "GPT-6-Sol"].map((name) => ({ id: name.toLowerCase(), name, description: "", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultEffort: "low" })),
      { id: "gpt-6-luna", name: "GPT-6-Luna", description: "Fast and affordable model for easier tasks.", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
      ...["GPT-5.6-Sol", "GPT-5.6-Terra", "GPT-5.6-Luna", "GPT-5.5"].map((name) => ({ id: name.toLowerCase(), name, description: "", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium" })),
    ],
    default: { model: "gpt-6.3-astra", effort: null },
  },
};

const CONFLICT: MergeFailure = { ok: false, message: "Merge stopped: 1 conflict with main.", output: null, conflicts: ["packages/core/src/node/store.ts"] };
const HOOK_REFUSED: MergeFailure = {
  ok: false,
  message: "The task's changes could not be committed.",
  output: [
    "[STARTED] Running tasks for staged files...",
    "[FAILED] eslint --max-warnings 0 [FAILED]",
    ...Array.from({ length: 27 }, (_, i) => `packages/core/src/node/git.ts\n  ${40 + i}:12  error  'found' is assigned a value but never used  no-unused-vars`),
    "✖ 27 problems (27 errors, 0 warnings)",
    "",
    "husky - pre-commit script failed (code 1)",
  ].join("\n"),
  conflicts: [],
};

type Is = (key: string, value: string) => boolean;

/** Later today, so it reads as a time of the day. */
const reset = () => min(-134);

/** How a turn ends when the plan has run out. */
function ranOut(is: Is): { status: "failed"; error: string; limit: { resetsAt: string | null } } | null {
  const until = is("plan", "out") || is("plan", "wait");
  if (!until && !is("plan", "unknown")) return null;
  return { status: "failed", error: `You’ve hit your usage limit. Try again ${until ? "at the reset" : "later"}.`, limit: { resetsAt: until ? reset() : null } };
}

function usageNow(is: Is): AppState["usage"] {
  if (is("plan", "key")) return { state: "none" };
  if (is("plan", "failed")) return { state: "failed", message: "failed to fetch codex rate limits: connection reset" };
  const used = is("plan", "out") || is("plan", "wait") ? 100 : is("plan", "high") ? 93 : 42;
  return {
    state: "plan",
    plan: "Plus",
    windows: [
      { name: "5-hour limit", usedPercent: used, resetsAt: reset() },
      { name: "Weekly limit", usedPercent: 18, resetsAt: min(-4 * 1440) },
    ],
    credits: null,
  };
}

function agents(is: Is): AppState["agents"] {
  if (is("codex", "scanning")) return [];
  if (is("codex", "missing")) {
    return [{ ...CODEX, state: "not-found", path: null, version: null, account: null, models: null, fix: "npm install -g @openai/codex", message: "Codex isn't installed, or isn't on your PATH." }];
  }
  if (is("codex", "outdated")) {
    return [{ ...CODEX, state: "outdated", version: "0.150.0", account: null, models: null, fix: "npm install -g @openai/codex@latest", message: "Codex 0.150.0 is too old. Agent Coordinator needs 0.151.0 or newer." }];
  }
  if (is("codex", "signed-out")) return [{ ...CODEX, state: "signed-out", account: null, fix: "codex login", message: "Codex isn't signed in." }];
  if (is("codex", "broken")) return [{ ...CODEX, state: "error", account: null, models: null, message: "Codex didn't start: node: bad option: --experimental-strip" }];
  return [CODEX];
}

function sampleState(is: Is, logs: Map<string, ThreadEvent[]>, diffs: Map<string, ThreadDiff>): AppState {
  const threads = [...logs.values()].map((l) => replay(l)!);
  const repo = !is("repo", "none") && !is("repo", "closed");
  const count = threads.filter((t) => t.worktreePath).length;
  const perThread = Object.fromEntries(threads.filter((t) => t.worktreePath).map((t, i) => [t.id, 460_000_000 + i * 11_000_000]));
  const empty = is("memory", "empty");
  return {
    project: is("repo", "closed")
      ? null
      : {
          name: "agent-coordinator",
          storageMode: "extension",
          root: "/home/dev/.vscode/ws",
          worktrees: repo ? { path: WORKTREES, label: "../agent-coordinator.worktrees" } : null,
        },
    repo: repo
      ? { ok: true, root: "/home/dev/agent-coordinator", branch: "main", empty: is("repo", "empty") }
      : {
          ok: false,
          ...(is("repo", "closed")
            ? { reason: "Agent Coordinator works in a folder on this computer.", fix: "open-folder" as const }
            : { reason: "This folder needs git before you can start tasks.", fix: "init-repository" as const }),
        },
    threads,
    agents: agents(is),
    agentsScannedAt: is("codex", "scanning") ? null : min(3),
    stats: Object.fromEntries(threads.flatMap((t) => (diffs.has(t.id) ? [[t.id, diffStats(diffs.get(t.id)!.files)]] : []))),
    worktreeUsage: repo
      ? { count, bytes: Object.values(perThread).reduce((a, b) => a + b, 0), perThread }
      : null,
    settings: { ...DEFAULT_SETTINGS, theme: Theme.catch("auto").parse(new URLSearchParams(location.search).get("look")), coordinatorModel: { model: null, effort: "high" }, startTasks: !is("start", "ask"), autoResume: !is("plan", "wait") },
    usage: null,
    hold: is("plan", "out") || is("plan", "wait") ? { until: reset() } : is("plan", "unknown") ? { until: null } : null,
    elsewhere: is("threads", "elsewhere") ? ["event-log-store", "worktree-manager"] : [],
    chat: { running: is("chat", "elsewhere"), elsewhere: is("chat", "elsewhere") },
    merging: is("merge", "running") ? ["memory-page-ui"] : [],
    mergeFailed: is("merge", "failed") ? { "memory-page-ui": HOOK_REFUSED } : {},
    memory: {
      preamble: "# Project memory",
      sections: [
        { heading: "Goals", body: empty ? "" : "- Run several agent threads on one repo without losing the plot\n- No backend, accounts or cloud sync", updatedBy: "user", updatedAt: min(60) },
        { heading: "Decisions", body: empty ? "" : "- JSONL event logs and Markdown memory, no database\n- One git worktree per thread", updatedBy: "user", updatedAt: min(180) },
        { heading: "Conventions", body: "", updatedBy: "coordinator", updatedAt: min(240) },
        { heading: "Open questions", body: empty ? "" : "- MIT or Apache-2.0?\n- May the coordinator start turns itself?", updatedBy: "coordinator", updatedAt: min(4) },
      ],
      proposals: empty
        ? []
        : [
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
}

function created(id: string, name: string, ago: number, place: Place = "worktree"): ThreadEvent {
  const ts = min(ago);
  const payload: Thread = {
    id,
    name,
    agent: "codex",
    status: "idle",
    place,
    queued: null,
    askedBy: "user",
    said: null,
    worktreePath: hasCopy({ place }) ? `${WORKTREES}/${id}` : null,
    branch: hasCopy({ place }) ? `ac/${id}` : null,
    baseBranch: "main",
    setup: null,
    agentSessionId: null,
    keptReason: null,
    discarded: false,
    usage: null,
    pendingApprovals: [],
    limited: null,
    resume: { auto: null, tries: 0 },
    note: null,
    model: null,
    markedDone: false,
    merged: null,
    createdAt: ts,
    updatedAt: ts,
  };
  return { v: 1, ts, threadId: id, type: "thread-created", payload };
}

function sampleThreads(is: Is): Map<string, ThreadEvent[]> {
  const logs = new Map<string, ThreadEvent[]>();
  if (is("threads", "none") || is("repo", "none") || is("repo", "closed") || is("repo", "empty")) return logs;
  const add = (id: string, name: string, ago: number, ...events: [number, NewEvent][]) =>
    logs.set(id, [created(id, name, ago), ...events.map(([m, e]) => ({ v: 1, ts: min(m), threadId: id, ...e }) as ThreadEvent)]);
  const session = (resumed = false): NewEvent => ({ type: "session-started", payload: { sessionId: "019a", resumed } });
  const asked = (text: string, by: "user" | "coordinator" = "user"): NewEvent => ({ type: "user-message", payload: { text, by } });
  const started: NewEvent = { type: "turn-started", payload: { turnId: "t" } };
  const ended = (status: "completed" | "interrupted" | "failed" = "completed", error: string | null = null): NewEvent => ({ type: "turn-complete", payload: { turnId: "t", status, error } });
  const said = (text: string): NewEvent => ({ type: "agent-message", payload: { itemId: text.slice(0, 12), text } });
  const ran = (title: string, output: string, exitCode = 0): NewEvent => ({
    type: "tool-call",
    payload: { itemId: title, tool: "command", title, status: exitCode ? "failed" : "completed", exitCode, output, durationMs: 120 },
  });
  const edited = (path: string, added: number, removed: number): NewEvent => ({ type: "file-change", payload: { itemId: path, status: "completed", files: [{ path, kind: "update", added, removed }] } });
  const used: NewEvent = { type: "usage", payload: { turnId: "t", usage: is("usage", "high") ? { ...USAGE, contextTokens: 172_000 } : USAGE } };
  const turn = (m: number): [number, NewEvent][] => [
    [m, asked("Add a function that lists worktrees, with a test.")],
    [m, session()],
    [m, started],
    [m - 0.2, said("I'll see how worktrees are read now, then add the function.")],
    [m - 0.4, ran("rg -n worktree packages/core/src", "packages/core/src/node/git.ts:42:  async addWorktree(")],
    [m - 1, edited("packages/core/src/node/git.ts", 12, 1)],
    [m - 1.6, edited("packages/core/test/git.test.ts", 5, 0)],
    [m - 1.8, ran("pnpm test --filter @agent-coordinator/core", "Tests  184 passed (184)")],
    [m - 2, said("I added `listWorktrees` to the git client:\n\n- It reads `git worktree list --porcelain -z`.\n- **Bare** and detached worktrees are left out.\n\nThe new test covers both.")],
    [m - 2, used],
    [m - 2, ended()],
  ];

  add(
    "worktree-manager",
    "Worktree manager",
    600,
    ...turn(30),
    [1, asked("Run the tests.")],
    [1, started],
    [0, { type: "approval-request", payload: { requestId: "r0", cwd: null, ...(APPROVALS.find(([kind]) => is("approval", kind)) ?? APPROVALS[0]!)[1] } }],
  );
  add("event-log-store", "Event log store", 90, [3, asked("Make appends survive a crash halfway through a line.")], [3, session()], [3, started], [2.8, ran("rg -n appendFile packages/core/src", "store.ts:88")], [2.6, ran("cat packages/core/src/node/store.ts", "export class Store {")], [2.4, said("The append and its newline are two writes. I'll make them one.")], [2.3, edited("packages/core/src/node/store.ts", 6, 2)], [2, ran("pnpm typecheck", "Done")], [2, used]);
  if (is("queue", "next")) logs.get("event-log-store")!.push({ v: 1, ts: min(1), threadId: "event-log-store", type: "queued", payload: { text: "Cover the truncated last line in a test too.", by: "coordinator", after: null } });
  add("memory-page-ui", "Memory page UI", 200, ...turn(20));
  add("routing-evals", "Routing evals", 12_960);
  if (is("setup", "running") || is("setup", "failed") || is("setup", "asks")) {
    const evals = logs.get("routing-evals")!;
    if (evals[0]!.type === "thread-created") evals[0]!.payload.setup = "due";
    const push = (e: NewEvent) => evals.push({ v: 1, ts: min(1), threadId: "routing-evals", ...e } as ThreadEvent);
    push({ type: "queued", payload: { text: "Write the first ten routing evals.", by: "user", after: null } });
    if (is("setup", "failed")) push({ type: "setup", payload: { result: "failed", note: "The setup command failed (exit 1)." } });
    if (is("setup", "asks")) push({ type: "setup", payload: { result: "asks", note: "This task has commits of its own, and the setup command could run code from them." } });
  }
  const readOnly = (id: string, name: string, ago: number, ...events: [number, NewEvent][]) => {
    add(id, name, ago, ...events);
    logs.get(id)![0] = created(id, name, ago, "read-only");
  };
  readOnly("diff-libraries", "Compare diff libraries", 4, [4, asked("Which diff library fits us best? Look at size, theming and wrapping.", "coordinator")], [4, session()], [4, started], ...(ranOut(is) ? [[3, { type: "turn-complete", payload: { turnId: "t", ...ranOut(is)! } }] as [number, NewEvent]] : []));
  readOnly(
    "unsafe-writes",
    "Find other unsafe writes",
    40,
    [40, asked("Does anything else write to disk without a temporary file?", "coordinator")],
    [40, session()],
    [40, started],
    [36, said("Two more places write the same way: `lease.ts` and `projects.ts`.")],
    [36, ended()],
  );
  add("store-docs", "Docs for the store", 2, [2, { type: "queued", payload: { text: "Write docs for the store: what it keeps, where, and how it survives a crash.", by: "coordinator", after: ranOut(is) ? null : "memory-page-ui" } }]);
  const docs = logs.get("store-docs")![0]!;
  if (docs.type === "thread-created") Object.assign(docs.payload, { place: "auto", worktreePath: null, branch: null });
  add(
    "crash-on-start",
    "Crash on start when the log folder is missing",
    300,
    [130, asked("Find out why the first start crashes.")],
    [130, session()],
    [130, started],
    [129, ran("node dist/index.js", "Error: ENOENT: no such file or directory, open 'logs/today.jsonl'", 1)],
    [128, { type: "error", payload: { message: "Codex stopped unexpectedly.", detail: "stream disconnected before completion: connection reset" } }],
    [128, ended("failed", "Codex stopped unexpectedly.")],
  );
  add(
    "mcp-spike",
    "MCP server spike",
    4000,
    ...turn(3000),
    [2900, { type: "merged", payload: { commit: "1a2b3c4d5e", into: "main", strategy: "squash", files: 4, tip: "e5d4c3" } }],
    [2900, { type: "worktree-removed", payload: { branchDeleted: true, discarded: false, reason: "merged" } }],
    [2900, { type: "status-changed", payload: { status: "archived" } }],
  );
  add(
    "old-sketch",
    "Old sketch",
    9000,
    [8000, { type: "status-changed", payload: { status: "archived" } }],
    [8000, { type: "worktree-kept", payload: { reason: "Its copy has uncommitted changes, so it was kept." } }],
  );
  if (is("threads", "many")) for (let i = 1; i <= 12; i++) add(`task-${i}`, `Small task number ${i}`, 300 + i);
  if (is("threads", "long")) {
    const many: [number, NewEvent][] = [];
    for (let i = 0; i < 500; i++) many.push(...turn(2000 - i).slice(i ? 2 : 0).filter(([, e]) => e.type !== "usage"));
    add("long", "A very long thread", 3000, ...many.slice(0, 3000));
  }
  return logs;
}

/** What a thread can ask, in the words the Codex adapter uses. */
const APPROVALS: [string, { kind: "command" | "file-change" | "other"; title: string; reason: string | null }][] = [
  ["command", { kind: "command", title: "pnpm test --filter @agent-coordinator/core", reason: "The tests write to a folder outside the repo." }],
  ["edit", { kind: "file-change", title: "Edit .git/config, which Codex protects", reason: null }],
  ["network", { kind: "other", title: "Connect to registry.npmjs.org", reason: "To install the packages the tests need." }],
  ["tool", { kind: "other", title: 'Use github · create_issue with {"title":"Torn last line","labels":["bug"]}', reason: "Opens an issue on GitHub." }],
];

const SUGGESTED: Setup = { command: "pnpm install", files: [".env", "packages/extension/.env.local"] };

const REPORT = "The tests pass, and the change is ready for you to review.";

const ANSWER = `Three tasks need you, and **Event log store** is still working:

- **Worktree manager** wants to run the core tests.
- **Crash on start** stopped with an error.
- **Memory page UI** is done and ready to review.

I would add a restart test next, since nothing covers a torn last line yet.`;

function sampleChat(is: Is): ChatEvent[] {
  const at = (m: number, e: NewChat) => ({ v: 1, ts: min(m), ...e }) as ChatEvent;
  const asked = at(9, { type: "user-message", payload: { text: "Where do things stand?" } });
  if (is("chat", "empty") || is("chat", "busy") || is("chat", "refused")) return [];
  if (is("chat", "elsewhere")) return [asked];
  if (is("chat", "failed")) return [asked, at(8, { type: "turn-complete", payload: { status: "failed", error: "Codex reached its usage limit. It resets at 14:00." } })];
  if (ranOut(is)) return [asked, at(3, { type: "turn-complete", payload: ranOut(is)! })];
  if (is("chat", "stopped")) return [asked, at(8, { type: "turn-complete", payload: { status: "interrupted", error: null } })];
  const exchange = (m: number, n: number): ChatEvent[] => [
    at(m, { type: "user-message", payload: { text: n ? `Question ${n}: what changed in the store?` : "Where do things stand?" } }),
    at(m, { type: "agent-message", payload: { itemId: `old${n}`, text: ANSWER, suggestions: [], memory: [] } }),
    at(m, { type: "turn-complete", payload: { status: "completed", error: null } }),
  ];
  if (is("chat", "news")) return news(at);
  const long = is("chat", "long") ? Array.from({ length: 30 }, (_, i) => exchange(400 - i * 10, i + 1)).flat() : [];
  const suggestions: Suggestion[] = is("chat", "many")
    ? ["Restart test", "Lease between two windows", "Say why a merge stopped", "Docs for the store", "Remove the old migration that nothing has needed since the first preview"].map(
        (name, i) => ({ type: "start-thread", place: "auto", after: null, id: `s${i}`, name, task: `${name}: write it, cover it with a test and say in the summary what is still open. ${"Keep the change small. ".repeat(i * 3)}` }),
      )
    : is("threads", "none")
    ? [{ type: "start-thread", place: "auto", after: null, id: "s-new", name: "Restart test", task: "Add a test that opens the event log after a torn write." }]
    : [
        { type: "start-thread", place: "auto", after: null, id: "s-log", name: "Event log store", task: "Make appends survive a crash halfway through a line." },
        { type: "message-thread", id: "s-msg", threadId: "routing-evals", text: "Start with the ten most common asks and write the expected task for each." },
      ];
  return [
    ...long,
    asked,
    at(8, {
      type: "agent-message",
      payload: {
        itemId: "a-old",
        text: ANSWER,
        suggestions,
        memory: [
          { heading: "Open questions", applied: true, undo: { id: "u-old", before: "- MIT or Apache-2.0?", after: "- MIT or Apache-2.0?\n- May the coordinator start turns itself?", by: "coordinator" } },
          { heading: "Decisions", applied: false, undo: null },
        ],
      },
    }),
    at(7, { type: "usage", payload: { usage: is("usage", "high") ? { ...USAGE, contextTokens: 215_000 } : USAGE } }),
    ...(is("threads", "none") ? [] : [at(7, { type: "suggestion-done", payload: { suggestionId: "s-log", outcome: "taken", threadId: "event-log-store", by: "coordinator" } })]),
    at(7, { type: "turn-complete", payload: { status: "completed", error: null } }),
  ];
}

/** The coordinator put tasks to work, and hears how they end. */
function news(at: (m: number, e: NewChat) => ChatEvent): ChatEvent[] {
  const task = (id: string, name: string, place: Place, after: string | null = null): Suggestion => ({ type: "start-thread", id: `s-${id}`, name, task: name, place, after });
  const started = (m: number, id: string) => at(m, { type: "suggestion-done", payload: { suggestionId: `s-${id}`, outcome: "taken", threadId: id, by: "coordinator" } });
  const said = (m: number, itemId: string, text: string, suggestions: Suggestion[] = [], memory: MemoryChange[] = []) => at(m, { type: "agent-message", payload: { itemId, text, suggestions, memory } });
  const ended = (m: number) => at(m, { type: "turn-complete", payload: { status: "completed", error: null } });
  return [
    at(40, { type: "user-message", payload: { text: "Build the memory page, and check if anything writes to disk in an unsafe way. Then document the store." } }),
    said(39.9, "n0", "I'll look at what writes to disk before I split this up."),
    said(39.6, "n1", "I started two tasks. The second only reads the code, so it needs no copy. The docs start once you merge the page.", [
      task("memory-page-ui", "Memory page UI", "auto"),
      task("unsafe-writes", "Find other unsafe writes", "read-only"),
      task("store-docs", "Docs for the store", "auto", "s-memory-page-ui"),
    ]),
    started(39.6, "memory-page-ui"),
    started(39.6, "unsafe-writes"),
    started(39.6, "store-docs"),
    ended(39.6),
    at(36, { type: "threads-finished", payload: { threads: [{ id: "unsafe-writes", name: "Find other unsafe writes", status: "completed" }] } }),
    said(36, "n2", "Two more places write the same way: `lease.ts` and `projects.ts`. I asked **Event log store** to cover both.", [], [
      { heading: "Decisions", applied: true, undo: { id: "u-news", before: "- One git worktree per thread", after: "- One git worktree per thread\n- Every write to disk is atomic", by: "user" } },
    ]),
    ended(36),
    at(18, { type: "threads-finished", payload: { threads: [{ id: "memory-page-ui", name: "Memory page UI", status: "completed" }] } }),
    said(18, "n3", "The page works and the tests pass. It is ready for you to review."),
    at(18, { type: "usage", payload: { usage: USAGE } }),
    ended(18),
  ];
}

function checks(is: Is): MergeCheck[] {
  const ok = (label: string): MergeCheck => ({ label, ok: true, detail: null });
  return [
    ok("The task is idle"),
    ok("The task's branch exists"),
    ok("main is checked out in the main folder"),
    is("merge", "blocked")
      ? { label: "main has no uncommitted changes", ok: false, detail: "2 files changed in the main folder. Commit or stash them first." }
      : ok("main has no uncommitted changes"),
    ok("There are changes to merge"),
    is("merge", "blocked")
      ? { label: "No untracked files in the way", ok: false, detail: "The main folder has an untracked file the merge would overwrite: notes.md. Move or delete it, then merge." }
      : ok("No untracked files in the way"),
    is("merge", "conflict")
      ? { label: "No conflicts with main", ok: false, detail: "1 file conflicts: packages/core/src/node/store.ts" }
      : ok("No conflicts with main"),
  ];
}

const SMALL_DIFF = `diff --git a/packages/core/src/node/store.ts b/packages/core/src/node/store.ts
--- a/packages/core/src/node/store.ts
+++ b/packages/core/src/node/store.ts
@@ -118,8 +118,15 @@ export class FileStore implements Store {
   async appendEvent(id: string, event: ThreadEvent): Promise<void> {
-    const line = JSON.stringify(event);
-    await this.log(id).append(line);
+    const line = \`\${JSON.stringify(event)}\\n\`;
+    const log = this.log(id);
+    // A crash can leave half a line at the end; start a fresh one so only that line is lost.
+    if (await log.endsMidLine()) await log.append("\\n");
+    await log.append(line);
+    await log.sync();
   }
`;

/** What each sample thread changed, as git prints it. */
const DIFFS: [string, string][] = [
  ["event-log-store", SMALL_DIFF],
  ["worktree-manager", SMALL_DIFF],
  [
    "memory-page-ui",
    `diff --git a/packages/core/src/node/git.ts b/packages/core/src/node/git.ts
--- a/packages/core/src/node/git.ts
+++ b/packages/core/src/node/git.ts
@@ -40,7 +40,19 @@ export class Git {
   async addWorktree(repo: string, dir: string, branch: string, from: string): Promise<void> {
-    await this.run(repo, ["worktree", "add", dir, "-b", branch, from]);
+    await this.run(repo, ["worktree", "add", "-b", branch, "--", dir, from]);
+  }
+
+  /** Every worktree of the repository that has a branch checked out, by branch. */
+  async listWorktrees(repo: string): Promise<Map<string, string>> {
+    const out = await this.run(repo, ["worktree", "list", "--porcelain", "-z"]);
+    const found = new Map<string, string>();
+    for (const entry of out.split("\\0\\0")) {
+      const branch = /^branch refs\\/heads\\/(.+)$/m.exec(entry.replaceAll("\\0", "\\n"))?.[1];
+      if (branch) found.set(branch, entry.slice("worktree ".length, entry.indexOf("\\0")));
+    }
+    return found;
   }
diff --git a/packages/core/test/git.test.ts b/packages/core/test/git.test.ts
new file mode 100644
--- /dev/null
+++ b/packages/core/test/git.test.ts
@@ -0,0 +1,5 @@
+import { expect, it } from "vitest";
+
+it("lists worktrees by branch", async () => {
+  expect(await git.listWorktrees(repo)).toEqual(new Map([["main", repo]]));
+});
diff --git a/docs/old-worktrees.md b/docs/old-worktrees.md
deleted file mode 100644
--- a/docs/old-worktrees.md
+++ /dev/null
@@ -1,2 +0,0 @@
-Worktrees used to live inside the store.
-They moved next to the repository.
diff --git a/assets/diagram.png b/assets/diagram.png
new file mode 100644
Binary files /dev/null and b/assets/diagram.png differ
`,
  ],
];
