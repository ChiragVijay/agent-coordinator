/**
 * Renders every screen and state the dev host can show. A thrown error, a React warning or any
 * other console error fails the test, so a page that would come up blank never ships.
 */
import { afterEach, describe, expect, it } from "vitest";
import { click, close, control, nameOf, open, pass, press, problems, reopen, text, type } from "./app";

afterEach(close);

/** What is open to complaint on every screen, whatever it shows. */
function check() {
  expect(problems).toEqual([]);
  expect(text()).not.toContain("ran into a problem");
  const controls = [...document.querySelectorAll("button, input, textarea, summary")];
  expect(controls.filter((el) => !nameOf(el) && !el.getAttribute("placeholder")).map((el) => el.outerHTML)).toEqual([]);
}

const states: [search: string, shows: string | RegExp, ...act: (() => Promise<void>)[]][] = [
  ["", "Three threads are open"],
  ["?empty=1", "Suggest three good first tasks"],
  ["?chat=empty", "Where do things stand?"],
  ["?chat=busy", "Reading packages/core"],
  ["?chat=elsewhere", "Answering in another VS Code window"],
  ["?chat=failed", /could not answer.*usage limit.*Try again/],
  ["?chat=stopped", /Stopped\..*Ask again/],
  ["?chat=refused", "The coordinator was stopped while it was starting.", () => type("Message the coordinator", "Hello"), () => click("Send")],
  ["?chat=long", "Question 30"],
  ["?chat=many", /Restart test.*Lease between two windows.*Docs for the store.*Show all/],
  ["?theme=hc-light", "Three threads are open"],
  ["?codex=missing", "npm install -g @openai/codex"],
  ["?codex=signed-out", "codex login"],
  ["?codex=broken", "Codex didn't start"],
  ["?codex=scanning", "Three threads are open"],
  ["?repo=none", "This folder needs git"],
  ["?repo=closed", "works in a folder on this computer"],
  ["?theme=hc", "Three threads are open"],
  ["?view=threads", /Needs you.*Worktree manager.*Crash on start.*Memory page UI.*Working.*Event log store.*Idle.*Routing evals/],
  ["?view=threads", "MCP server spike", () => click("Archived (2)")],
  ["?view=threads&threads=none", "No threads yet"],
  ["?view=threads&threads=many&limit=1", "8 of 8 worktrees"],
  ["?view=threads&threads=many", /Small task number 7/, () => type("Filter threads", "number 7")],
  ["?view=threads&threads=elsewhere", "Running in another window"],
  ["?view=threads&repo=none", "This folder needs git"],
  ["?view=new-thread", "What should Codex do?"],
  ["?view=new-thread&limit=1", "You can go on, or make room first"],
  ["?view=new-thread&codex=signed-out", "codex login"],
  ["?view=new-thread&create=refused", "main has no commits yet", () => type("What should Codex do?", "Fix it"), () => click("Start thread"), () => pass(900)],
  ["?thread=worktree-manager", /wants to run this commandpnpm test.*Codex says: The tests write.*reach the network and files outside this thread's copy.*this exact command until Codex restarts/],
  ["?thread=worktree-manager&approval=edit", "Codex wants to edit .git/config, which Codex protectsAllow"],
  ["?thread=worktree-manager&approval=network", "Codex wants to connect to registry.npmjs.orgTo install"],
  ["?thread=worktree-manager&approval=tool", 'Codex wants to use github · create_issue{"title":"Torn last line"'],
  ["?thread=event-log-store", "Running pnpm test"],
  ["?thread=memory-page-ui", "Review and merge"],
  ["?thread=memory-page-ui", "Done 18m ago"],
  ["?thread=memory-page-ui", "rg -n worktree", () => click(/^Ran 1 command/)],
  ["?thread=memory-page-ui", "Open a terminal here", () => click("More actions")],
  ["?thread=memory-page-ui", "Used in total", () => click(/% full$/)],
  ["?thread=memory-page-ui&codex=missing", "npm install -g @openai/codex"],
  ["?thread=routing-evals", "Started from main"],
  ["?thread=crash-on-start", "Restart Codex"],
  ["?thread=mcp-spike", "Only its history is left"],
  ["?thread=old-sketch", "Restore"],
  ["?thread=worktree-manager&threads=elsewhere", "Running in another VS Code window"],
  ["?thread=long&threads=long", "Ran 1 command"],
  ["?thread=memory-page-ui&review=1", /git\.ts.*Line 40.*listWorktrees/],
  ["?thread=routing-evals&review=1", "No changes yet"],
  ["?thread=memory-page-ui&review=1", "No conflicts with main", () => click("Merge…"), () => pass(500)],
  ["?thread=memory-page-ui&review=1&merge=blocked", "Commit or stash them first", () => click("Merge…"), () => pass(500)],
  ["?thread=memory-page-ui&review=1&merge=conflict", "Ask Codex to fix it", () => click("Merge…"), () => pass(500)],
  ["?thread=memory-page-ui&review=1&merge=fails", "Merge stopped", () => click("Merge…"), () => pass(500), () => click("Merge and clean up"), () => pass(900)],
  ["?view=cleanup", "Remove 1 and free"],
  ["?view=cleanup&cleanup=none", "Nothing to clean up"],
  ["?view=memory", "suggests a change to"],
  ["?view=memory", "Cancel", () => click("Edit Goals")],
  ["?view=memory&empty=1", "Nothing here yet"],
  ["?view=memory&repo=none", "Every chat and thread starts with this"],
];

describe("every screen and state", () => {
  it.each(states)("%s shows %s", async (search, shows, ...act) => {
    await open(search);
    for (const step of act) await step();
    if (typeof shows === "string") expect(text()).toContain(shows);
    else expect(text()).toMatch(shows);
    check();
  });
});

describe("the whole way through", () => {
  it("asks, takes a suggestion, answers an approval, reviews and merges", async () => {
    await open("?chat=empty");
    await type("Message the coordinator", "What next?");
    await press("Message the coordinator", "Enter");
    expect(text()).toContain("Reading the project memory");
    await pass(6000);
    // The action block is for the program, not for the reader.
    expect(text()).not.toContain('"suggestions"');
    await click("Start thread");
    await pass(4000);
    // The strip on top says what it wants; the suggestion that was taken says where it stands.
    expect(text()).toContain("Restart testNeeds approval");
    expect(text()).toContain("Restart testnowWants to run pnpm test");
    await click(/^Restart test/);
    // Codex announces the command before it asks. It is not running yet.
    expect(text()).toContain("Codex wants to run this command");
    expect(text()).not.toContain("Running pnpm test");
    await click("Allow");
    expect(text()).toContain("Running pnpm test");
    await pass(6000);
    expect(text()).toContain("You allowed pnpm test");
    await click("Review and merge");
    await pass(200);
    await click("Merge…");
    await pass(500);
    await click("Merge and clean up");
    await pass(900);
    expect(text()).toContain("Merged into main as 9c3f1d2. Also removed the worktree, deleted the branch and archived the thread.");
    check();
  });

  it("shows the reply so far, once, when the sidebar is opened again in the middle of it", async () => {
    await open("?chat=empty");
    await type("Message the coordinator", "What next?");
    await click("Send");
    await pass(1700);
    expect(text()).toContain("Three threads are open");
    await reopen();
    expect(text()).toMatch(/What next\?Three threads are open and one needs you/);
    expect(text().match(/Three threads are open/g)).toHaveLength(1);
    await click("Threads");
    await click("Chat");
    await pass(200);
    expect(text().match(/Three threads are open/g)).toHaveLength(1);
    await pass(6000);
    expect(text().match(/Three threads are open/g)).toHaveLength(1);
    expect(text()).toContain("nothing covers a torn last line yet.");
    expect(text()).toContain("Start thread");
    check();
  });

  it("stops a reply, starts a new chat and dismisses a suggestion", async () => {
    await open("");
    await click("Dismiss");
    expect(text()).not.toContain("Routing evals");
    await type("Message the coordinator", "What next?");
    await click("Send");
    await click("Stop");
    expect(text()).toContain("Stopped.");
    await click("New chat");
    expect(text()).toContain("Ask about agent-coordinator");
    check();
  });

  it("starts a thread in one step, renames, archives and restores it", async () => {
    await open("?view=threads");
    await click("New thread");
    await type("What should Codex do?", "Add a restart test");
    await press("What should Codex do?", "Enter");
    await pass(5000);
    expect(text()).toContain("Add a restart testac/add-a-restart-test");
    await click("Deny");
    await pass(4000);
    await click("More actions");
    await click("Rename");
    await type("Thread name", "Torn lines");
    await press("Thread name", "Enter");
    expect(text()).toContain("Renamed to “Torn lines”.");
    await click("More actions");
    await click("Archive");
    await click("Restore");
    await pass(600);
    expect(text()).toContain("Restored.");
    check();
  });

  it("does not take the second half of a double click on Merge… for a yes", async () => {
    await open("?thread=memory-page-ui&review=1");
    await click("Merge…");
    await pass(500);
    control("Merge and clean up").dispatchEvent(new MouseEvent("click", { detail: 2, bubbles: true, cancelable: true }));
    await pass(900);
    expect(text()).toContain("Commit message");
    await click("Merge and clean up");
    await pass(900);
    expect(text()).toContain("Merged into main");
    check();
  });

  it("starts a thread at the worktree limit too, and only says so", async () => {
    await open("?view=new-thread&limit=1");
    await type("What should Codex do?", "Add a restart test");
    await click("Start thread");
    await pass(1500);
    expect(text()).toContain("ac/add-a-restart-test");
    check();
  });

  it("keeps a memory change among the suggestions until it is answered", async () => {
    await open("");
    expect(text()).toContain("Change Decisions in memory");
    await click("See the change");
    await click("Accept");
    await click("Chat");
    await pass(100);
    expect(text()).toContain("Updated Open questions in memory");
    expect(text()).not.toContain("Change Decisions in memory");
    check();
  });

  it("folds a very long message and opens it again", async () => {
    await open("?chat=empty");
    await type("Message the coordinator", "Read this. ".repeat(200));
    await click("Send");
    expect(document.querySelector(".msg .clamped")).not.toBeNull();
    await click("Show all");
    expect(document.querySelector(".msg .clamped")).toBeNull();
    check();
  });

  it("edits memory, answers a suggested change and cleans up", async () => {
    await open("?view=memory");
    await click("Edit Goals");
    await type("Goals text", "- Ship it");
    await click("Save");
    expect(text()).toContain("Ship it");
    await click("Accept");
    expect(text()).toContain("in a folder next to the repo");
    await click("Threads");
    await click("Clean up…");
    await pass(200);
    await click(/^Remove 1/);
    await pass(700);
    expect(text()).not.toContain("Routing evals");
    check();
  });
});
