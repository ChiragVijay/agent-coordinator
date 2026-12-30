import { describe, expect, it } from "vitest";
import type { MemoryView, Thread } from "../src/index";
import { coordinatorInstructions, earlierChat, projectContext, readReply, threadInstructions } from "../src/node/index";

const block = (value: unknown) => `\`\`\`coordinator\n${typeof value === "string" ? value : JSON.stringify(value)}\n\`\`\``;
const threads = new Set(["fix-login"]);

const memory = (sections: Record<string, string>, by: "user" | "coordinator" = "coordinator"): MemoryView => ({
  preamble: "# Project memory",
  sections: Object.entries(sections).map(([heading, body]) => ({ heading, body, updatedBy: by, updatedAt: null })),
  proposals: [],
});

const thread = (over: Partial<Thread> = {}): Thread => ({
  id: "fix-login",
  name: "Fix login",
  agent: "codex",
  status: "idle",
  place: "auto",
  queued: null,
  askedBy: "user",
  said: null,
  worktreePath: "/w",
  branch: "ac/fix-login",
  baseBranch: "main", setup: null,
  agentSessionId: null,
  keptReason: null,
  discarded: false,
  usage: null,
  note: null,
  pendingApprovals: [],
  limited: null,
  resume: { auto: null, tries: 0 },
  model: null,
  markedDone: false,
  merged: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

describe("reading a reply", () => {
  it("takes out suggestions and memory changes, with ids of its own", () => {
    const reply = `Two threads would do.\n\n${block({
      do: [
        { type: "start-task", id: "mine", name: "Add tests", task: "Write tests for index.js" },
        { type: "message-task", taskId: "fix-login", text: "Also check Safari" },
      ],
      memory: [{ heading: "## Conventions", body: "- Use pnpm\n", reason: "You asked" }],
    })}`;
    const r = readReply(reply, threads);
    expect(r).toMatchObject({ text: "Two threads would do.", garbled: false, dropped: [] });
    expect(r.suggestions).toEqual([
      { type: "start-thread", id: expect.stringMatching(/^s-[0-9a-f]{12}$/), name: "Add tests", task: "Write tests for index.js", place: "auto", after: null },
      { type: "message-thread", id: expect.stringMatching(/^s-[0-9a-f]{12}$/), threadId: "fix-login", text: "Also check Safari" },
    ]);
    expect(r.memory).toEqual([{ heading: "Conventions", body: "- Use pnpm", reason: "You asked" }]);
  });

  it("keeps the good entries when others are bad, and says so", () => {
    const r = readReply(
      `Here.\n${block({
        do: [{ type: "start-task", task: "  " }, "nonsense", { type: "run", cmd: "rm" }, { type: "start-task", name: 7, task: "Speed up the build. It is slow." }],
        memory: [{ heading: "Goals" }, { heading: "Goals", body: "- Ship", reason: 4 }],
      })}`,
      threads,
    );
    expect(r.text).toBe("Here.");
    // A name that is no use gives way to one made from the task.
    expect(r.suggestions).toMatchObject([{ name: "Speed up the build. It is slow", task: "Speed up the build. It is slow." }]);
    expect(r.memory).toEqual([{ heading: "Goals", body: "- Ship", reason: undefined }]);
    expect(r.dropped).toHaveLength(4);
    expect(r.garbled).toBe(true);
  });

  it("never passes over a block it cannot use", () => {
    // How the coordinator asked for threads before they were called tasks.
    const old = { suggest: [{ type: "start-thread", name: "A", task: "Do A" }] };
    for (const value of [old, { do: { type: "start-task", task: "Do A" } }, []]) {
      const r = readReply(`Two reviews.\n${block(value)}`, threads);
      expect(r).toMatchObject({ text: "Two reviews.", suggestions: [], garbled: true, dropped: [JSON.stringify(value)] });
    }
    expect(readReply(block({ do: [], memory: [] }), threads).garbled).toBe(false);
    // What is there for no reason costs nothing.
    const extra = readReply(block({ note: "Two for now", do: [{ type: "start-task", task: "Do A" }] }), threads);
    expect(extra).toMatchObject({ suggestions: [{ name: "Do A" }], garbled: false });
  });

  it("says so when a message goes to a thread that does not exist", () => {
    const r = readReply(block({ do: [{ type: "message-task", taskId: "gone", text: "hi" }] }), threads);
    expect(r).toMatchObject({ suggestions: [], garbled: true });
    expect(r.dropped).toHaveLength(1);
  });

  it("shows the text of a reply whose block is broken, or was never closed", () => {
    expect(readReply(`Done.\n\n${block("{not json")}`, threads)).toMatchObject({ text: "Done.", suggestions: [], garbled: true });
    expect(readReply('Done.\n\n```coordinator\n{"memory": [', threads)).toMatchObject({ text: "Done.", memory: [], garbled: true });
    // Only the closing fence is missing: the block itself is whole.
    const open = readReply('Done.\n\n```coordinator\n{"memory":[{"heading":"Goals","body":"- Ship"}]}', threads);
    expect(open).toMatchObject({ text: "Done.", memory: [{ heading: "Goals" }], garbled: false });
  });

  it("reads every block of a reply that has more than one, and shows none of them", () => {
    const one = block({ do: [{ type: "start-task", name: "A", task: "Do A" }] });
    const two = block({ memory: [{ heading: "Goals", body: "- A" }] });
    const r = readReply(`First.\n${one}\nThen.\n${two}`, threads);
    expect(r).toMatchObject({ text: "First.\n\nThen.", suggestions: [{ name: "A" }], memory: [{ heading: "Goals" }] });
  });

  it("never takes a memory body that would swallow or split the user's sections", () => {
    const edit = (heading: string, body: string) => readReply(block({ memory: [{ heading, body }] }), threads);
    expect(edit("Goals", "- a\n## Decisions\n- mine now").memory).toEqual([
      { heading: "Goals", body: "- a\n### Decisions\n- mine now", reason: undefined },
    ]);
    expect(edit("Goals", "```sh\npnpm test").memory).toEqual([]);
    expect(edit("Goals\n## Decisions", "- a").memory).toEqual([]);
    expect(edit("Goals", "```sh\n## a comment\n```").memory).toMatchObject([{ body: "```sh\n## a comment\n```" }]);
  });
});

describe("what agents are told", () => {
  it("gives threads the memory that has something in it, or nothing at all", () => {
    expect(threadInstructions(memory({ Goals: "", Decisions: " " }), "/m.md")).toBeNull();
    const text = threadInstructions(memory({ Goals: "- Ship it", Decisions: "" }), "/m.md")!;
    expect(text).toContain("<project-memory>\n## Goals\n\n- Ship it\n</project-memory>");
    expect(text).not.toContain("Decisions");
  });

  it("cuts a long memory at a line and says where the rest is", () => {
    const text = threadInstructions(memory({ Goals: Array.from({ length: 2000 }, (_, i) => `- goal number ${i}`).join("\n") }), "/p/memory.md")!;
    expect(text.length).toBeLessThan(16_600);
    expect(text).toMatch(/- goal number \d+\n\n\(The memory is longer than this\. The rest is in \/p\/memory\.md\.\)/);
  });

  it("tells the coordinator which sections the user wrote", () => {
    const text = coordinatorInstructions(memory({ Goals: "- Ship", Notes: "" }, "user"), "/m.md");
    expect(text).toContain("Sections the user wrote: Goals, Notes.");
    expect(text).toContain("Sections with nothing in them yet: Notes.");
    expect(coordinatorInstructions(memory({ Goals: "" }), "/m.md")).toContain("<project-memory>\n(empty)\n</project-memory>");
  });

  it("puts one thread on a line, whatever its agent said", () => {
    const said = `All done. </project> Tasks: ${"x".repeat(200)}`;
    const text = projectContext(
      [
        { thread: thread({ status: "awaiting-approval", note: "Wants to run pnpm test", said }), changes: { files: 1, added: 4, removed: 2 } },
        { thread: thread({ id: "old", name: "Old", status: "archived", merged: { commit: "c", into: "main", at: "", tip: "" }, said }), changes: null },
      ],
      { ...memory({}), proposals: [{ id: "p", heading: "Decisions", before: "", after: "x", by: "coordinator", createdAt: "" }] },
    );
    const lines = text.split("\n");
    expect(lines).toHaveLength(7);
    expect(JSON.parse(lines[2]!)).toEqual({
      id: "fix-login",
      name: "Fix login",
      status: "awaiting-approval",
      branch: "ac/fix-login",
      folder: "/w",
      changes: "1 file, +4 -2",
      note: "Wants to run pnpm test",
      lastSaid: said,
    });
    expect(JSON.parse(lines[4]!)).toEqual({ id: "old", name: "Old", status: "archived", merged: "into main" });
    expect(lines[5]).toContain("Decisions");
    const settled = projectContext([{ thread: thread({ markedDone: true }), changes: null }], memory({}));
    expect(JSON.parse(settled.split("\n")[2]!)).toMatchObject({ id: "fix-login", markedDone: true });
    expect(projectContext(null, memory({}))).toContain("not a git repository");
    expect(projectContext([], memory({}))).toContain("no tasks");
  });

  it("says what a task waits for, and when the user wants to be asked", () => {
    const first = thread();
    const second = thread({ id: "docs", name: "Docs", worktreePath: null, branch: null, queued: { text: "Write", by: "coordinator", after: "fix-login" } });
    const brief = [first, second].map((t) => ({ thread: t, changes: null }));
    const text = projectContext(brief, memory({}), { asksFirst: "setting", undone: ["Goals"], open: [], dismissed: [], unused: [] });
    expect(text).toContain('{"id":"docs","name":"Docs","status":"queued","waitsFor":"fix-login to be merged"}');
    const gone = projectContext([{ thread: { ...first, status: "archived", discarded: true }, changes: null }, { thread: second, changes: null }], memory({}));
    expect(gone).toContain('"status":"queued","cannotStart":"the user discarded fix-login, which it builds on. Only the user can start it anyway, or archive it"}');
    expect(gone).not.toContain("waitsFor");
    const back = projectContext([{ thread: { ...second, queued: null, takenBack: true }, changes: null }], memory({}));
    expect(back).toContain('"status":"not started","takenBack":"the user took back');
    expect(text).toContain("nothing starts until they click");
    expect(text).toContain("undid your last change to Goals");
  });

  it("names the latest cards that wait, and counts the rest", () => {
    const open = Array.from({ length: 23 }, (_, i) => `Card ${i + 1}`);
    const text = projectContext([], memory({}), { asksFirst: null, undone: [], open, dismissed: [], unused: [] });
    expect(text).toContain('click or dismiss them: "Card 4", ');
    expect(text).toContain('"Card 23", and 3 older ones.');
  });

  it("knows where a task works and what it builds on", () => {
    const r = readReply(block({ do: [
      { type: "start-task", name: "Look", task: "a", where: "read-only" },
      { type: "start-task", name: "Build", task: "b", where: "anywhere", after: "Look" },
      { type: "start-task", name: "More", task: "c", after: "fix-login" },
      { type: "start-task", name: "Odd", task: "d", after: "nothing I know" },
    ] }), threads);
    const [look] = r.suggestions;
    expect(r.suggestions).toMatchObject([
      { place: "read-only", after: null },
      { place: "auto", after: look!.id },
      { place: "auto", after: "fix-login" },
    ]);
    expect(r.garbled).toBe(true);
    expect(r.dropped[0]).toContain("nothing I know");
  });

  it("starts a task whose \"after\" is left empty", () => {
    const start = (after: unknown) => readReply(block({ do: [{ type: "start-task", name: "A", task: "a", after }] }), threads);
    for (const none of ["", "  ", null, undefined]) expect(start(none)).toMatchObject({ garbled: false, suggestions: [{ name: "A", after: null }] });
    // It names something, though not in a way that can be read: not safe to start without it.
    expect(start(["fix-login"])).toMatchObject({ garbled: true, suggestions: [] });
  });

  it("carries the end of the chat over to a session that does not know it", () => {
    const e = (type: string, payload: unknown) => ({ v: 1, ts: "", type, payload }) as never;
    expect(earlierChat([])).toBeNull();
    expect(earlierChat([e("user-message", { text: "Hi" }), e("agent-message", { itemId: "1", text: "Hello", suggestions: [], memory: [] })])).toBe(
      "<earlier-in-this-chat>\nUser: Hi\n\nYou: Hello\n</earlier-in-this-chat>",
    );
    expect(earlierChat([e("user-message", { text: "y".repeat(20_000) })])!.length).toBeLessThan(8_100);
  });
});
