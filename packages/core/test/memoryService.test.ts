import { readFileSync, utimesSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { openWorkspace } from "../src/node/workspace";
import { tempDir } from "./helpers";

async function setup() {
  const root = tempDir();
  const ws = await openWorkspace({ root, mode: "extension", name: "demo", repoRoot: null });
  return { ...ws, root };
}

describe("MemoryService", () => {
  it("starts with the default sections, owned by the coordinator", async () => {
    const { memory } = await setup();
    const view = await memory.view();
    expect(view.preamble).toBe("# Project memory");
    expect(view.sections.map((s) => s.heading)).toEqual(["Goals", "Decisions", "Conventions", "Open questions"]);
    expect(view.sections.every((s) => s.updatedBy === "coordinator")).toBe(true);
  });

  it("lets the coordinator write a section it owns", async () => {
    const { memory } = await setup();
    expect(await memory.writeSection("Decisions", "- JSONL logs", "coordinator")).toEqual({ applied: true, before: "", by: "coordinator" });
    const s = (await memory.view()).sections.find((x) => x.heading === "Decisions");
    expect(s).toMatchObject({ body: "- JSONL logs", updatedBy: "coordinator" });
  });

  it("never overwrites a section the user edited: it files a proposal instead", async () => {
    const { memory, store } = await setup();
    await memory.writeSection("Goals", "- mine", "user");
    const result = await memory.writeSection("Goals", "- theirs", "coordinator", { reason: "From thread X" });
    expect(result.applied).toBe(false);

    const view = await memory.view();
    expect(view.sections.find((s) => s.heading === "Goals")).toMatchObject({ body: "- mine", updatedBy: "user" });
    expect(view.proposals).toHaveLength(1);
    expect(view.proposals[0]).toMatchObject({ heading: "Goals", before: "- mine", after: "- theirs", reason: "From thread X" });
    expect(readFileSync(store.memoryFile, "utf8")).not.toContain("theirs");
  });

  it("keeps one open proposal per section", async () => {
    const { memory } = await setup();
    await memory.writeSection("Goals", "- mine", "user");
    await memory.writeSection("Goals", "- v1", "coordinator");
    await memory.writeSection("Goals", "- v2", "coordinator");
    const { proposals } = await memory.view();
    expect(proposals.map((p) => p.after)).toEqual(["- v2"]);
  });

  it("applies an accepted proposal and keeps the section user-owned", async () => {
    const { memory } = await setup();
    await memory.writeSection("Goals", "- mine", "user");
    const r = await memory.writeSection("Goals", "- ours\n- more", "coordinator");
    if (r.applied) throw new Error("expected a proposal");
    await memory.acceptProposal(r.proposal.id);
    const view = await memory.view();
    expect(view.proposals).toEqual([]);
    expect(view.sections.find((s) => s.heading === "Goals")).toMatchObject({ body: "- ours\n- more", updatedBy: "user" });
  });

  it("lets the coordinator add to a section the user wrote, but not change or drop a line of it", async () => {
    const { memory } = await setup();
    await memory.writeSection("Goals", "- one\n\n- two", "user");
    expect((await memory.writeSection("Goals", "- one\n- between\n- two\n- three", "coordinator")).applied).toBe(true);
    expect((await memory.view()).sections.find((s) => s.heading === "Goals")!.updatedBy).toBe("user");
    for (const body of ["- one\n- two", "- two\n- between\n- one\n- three", "- one\n- between!\n- two\n- three", ""]) {
      expect((await memory.writeSection("Goals", body, "coordinator")).applied).toBe(false);
    }
  });

  it("drops a dismissed proposal without touching memory", async () => {
    const { memory } = await setup();
    await memory.writeSection("Goals", "- mine", "user");
    const r = await memory.writeSection("Goals", "- other", "coordinator");
    if (r.applied) throw new Error("expected a proposal");
    await memory.dismissProposal(r.proposal.id);
    const view = await memory.view();
    expect(view.proposals).toEqual([]);
    expect(view.sections.find((s) => s.heading === "Goals")?.body).toBe("- mine");
  });

  it("treats a hand edit of memory.md as the user's, so the coordinator cannot overwrite it", async () => {
    const { memory, store } = await setup();
    const text = readFileSync(store.memoryFile, "utf8").replace("## Decisions", "## Decisions\n\n- typed in the editor");
    writeFileSync(store.memoryFile, text);
    const when = new Date("2026-01-02T03:04:05Z");
    utimesSync(store.memoryFile, when, when);

    const view = await memory.view();
    expect(view.sections.find((s) => s.heading === "Decisions")).toMatchObject({
      updatedBy: "user",
      updatedAt: when.toISOString(),
    });
    const r = await memory.writeSection("Decisions", "- replaced", "coordinator");
    expect(r.applied).toBe(false);
    // An unrelated coordinator write keeps the hand edit intact and attributed to the user.
    await memory.writeSection("Goals", "- g", "coordinator");
    const after = await memory.view();
    expect(after.sections.find((s) => s.heading === "Decisions")).toMatchObject({
      body: "- typed in the editor",
      updatedBy: "user",
    });
  });

  it("keeps Windows line endings in a memory.md that has them", async () => {
    const { memory, store } = await setup();
    writeFileSync(store.memoryFile, readFileSync(store.memoryFile, "utf8").replace(/\n/g, "\r\n"));
    await memory.writeSection("Goals", "- one\n- two", "user");
    const text = readFileSync(store.memoryFile, "utf8");
    expect(text).toContain("- one\r\n- two");
    expect(text.replace(/\r\n/g, "")).not.toContain("\n");
    // A CRLF file is not a hand edit: the coordinator's sections stay its own.
    expect((await memory.view()).sections.find((s) => s.heading === "Decisions")?.updatedBy).toBe("coordinator");
  });

  it("refuses to write to a heading two sections share, and leaves the file as it was", async () => {
    const { memory, store } = await setup();
    await memory.writeSection("Goals", "- mine", "user");
    const r = await memory.writeSection("Goals", "- mine, extended", "coordinator");
    if (r.applied) throw new Error("expected a proposal");

    const text = readFileSync(store.memoryFile, "utf8") + "\n## Goals\n\n- second copy, typed by hand\n";
    writeFileSync(store.memoryFile, text);

    await expect(memory.writeSection("Goals", "- edited", "user")).rejects.toThrow(/more than one section called "Goals"/);
    await expect(memory.writeSection("Goals", "- drafted", "coordinator")).rejects.toThrow(/more than one section/);
    await expect(memory.acceptProposal(r.proposal.id)).rejects.toThrow(/more than one section/);
    expect(readFileSync(store.memoryFile, "utf8")).toBe(text);

    // Other sections still save normally.
    await memory.writeSection("Decisions", "- d", "user");
    const goals = (await memory.view()).sections.filter((s) => s.heading === "Goals");
    expect(goals.map((s) => s.body)).toEqual(["- mine", "- second copy, typed by hand"]);
  });

  it("adds a new section once", async () => {
    const { memory } = await setup();
    await memory.addSection("Risks");
    await memory.addSection("Risks");
    const headings = (await memory.view()).sections.map((s) => s.heading);
    expect(headings.filter((h) => h === "Risks")).toHaveLength(1);
  });
});
