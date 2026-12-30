/**
 * Renders every screen and state the dev host can show. A thrown error, a React warning or any
 * other console error fails the test, so a page that would come up blank never ships.
 */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatEvent, MergeFailure, WebviewMessage } from "@agent-coordinator/core";
import { setDevHost } from "../src/host";
import { CHAT_BOX, TASK_BOX, threadBox, useStore } from "../src/store";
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
  ["", "Three tasks need you"],
  ["?empty=1", "Suggest three good first tasks"],
  ["?chat=empty", "Where do things stand?"],
  ["?chat=busy", "Reading packages/core"],
  ["?chat=elsewhere", "Answering in another VS Code window"],
  ["?chat=failed", /could not answer.*usage limit.*Try again/],
  ["?chat=stopped", /Stopped\..*Ask again/],
  ["?chat=refused", "The coordinator was stopped while it was starting.", () => type("Message the coordinator", "Hello"), () => click("Send")],
  ["?chat=long", "Question 30"],
  ["?chat=many", /Restart test.*Lease between two windows.*Docs for the store.*Show all/],
  ["?theme=hc-light", "Three tasks need you"],
  ["?codex=missing", "npm install -g @openai/codex"],
  ["?codex=outdated", /Codex 0\.150\.0 is too old.*needs 0\.151\.0 or newer\. Run npm install -g @openai\/codex@latest in a terminal/],
  ["?codex=signed-out", "codex login"],
  ["?codex=broken", "Codex didn't start"],
  ["?codex=scanning", "Three tasks need you"],
  ["?repo=none", "This folder needs git"],
  ["?repo=closed", "works in a folder on this computer"],
  ["?theme=hc", "Three tasks need you"],
  ["?chat=news", /Docs for the storeQueuedStarts when you merge Memory page UI.*Find other unsafe writes finished.*Added to Decisions: Every write to disk is atomicUndo.*Memory page UI finished.*Ready to review4 files/],
  ["?view=threads", /Needs you.*Worktree manager.*Crash on start.*Memory page UI.*Working · 2 of 5.*Event log store.*Compare diff libraries.*Queued.*Docs for the store.*Done.*Routing evals.*Two more places write the same way: lease\.ts/],
  ["?view=threads", "MCP server spike", () => click("Archived (2)")],
  ["?view=threads&threads=none", "No tasks yet"],
  ["?view=threads&threads=many", "copies on disk, "],
  ["?view=threads&threads=many", /Small task number 7/, () => type("Filter tasks", "number 7")],
  ["?view=threads&threads=elsewhere", "Running in another window"],
  ["?view=threads&repo=none", "This folder needs git"],
  ["?view=new-thread", "What should Codex do?"],
  ["?view=new-thread", "It cannot change anything", () => click("Where it works: Auto"), () => click(/^Read-only/)],
  ["?view=new-thread&codex=signed-out", "codex login"],
  ["?view=new-thread&create=refused", "This repository has no commits yet", () => type("What should Codex do?", "Fix it"), () => click("Start"), () => pass(900)],
  ["?thread=worktree-manager", /wants to run this commandpnpm test.*Codex says: The tests write.*reach the network and files outside the task's folder.*this exact command until Codex restarts/],
  ["?thread=worktree-manager&approval=edit", "Codex wants to edit .git/config, which Codex protectsAllow"],
  ["?thread=worktree-manager&approval=network", "Codex wants to connect to registry.npmjs.orgTo install"],
  ["?thread=worktree-manager&approval=tool", 'Codex wants to use github · create_issue{"title":"Torn last line"'],
  ["?thread=event-log-store", /2 earlier steps.*Working for 3m · Running pnpm test/],
  ["?thread=memory-page-ui", "Review and merge"],
  ["?thread=memory-page-ui", "Worked for 2m +17 −1I added"],
  ["?thread=memory-page-ui", "rg -n worktree", () => click(/^Worked for/)],
  ["?thread=memory-page-ui", "Open a terminal here", () => click("More actions")],
  ["?thread=memory-page-ui&usage=high", "Total used", () => click("Context 67% full")],
  ["?thread=memory-page-ui&codex=missing", "npm install -g @openai/codex"],
  ["?thread=routing-evals", "Started from main"],
  ["?thread=store-docs", /From the coordinatorWrite docs for the store.*Queued\. Starts when you merge Memory page UI\.Start now/],
  ["?thread=unsafe-writes", /Read-only.*From the coordinator/],
  ["?thread=crash-on-start", "Restart Codex"],
  ["?thread=mcp-spike", "Only its history is left"],
  ["?thread=old-sketch", "Restore"],
  ["?thread=worktree-manager&threads=elsewhere", "Running in another VS Code window"],
  ["?thread=long&threads=long", "Worked for 2m"],
  ["?thread=memory-page-ui&review=1", /git\.ts.*4 files|4 files.*git\.ts/],
  ["?thread=routing-evals&review=1", "No changes yet"],
  ["?thread=memory-page-ui&review=1", "No conflicts with main", () => click("Merge…"), () => pass(500)],
  ["?thread=memory-page-ui&review=1&merge=running", "Merging…Commit hooks can make this take a while"],
  ["?thread=memory-page-ui&merge=running", "Merging…Commit hooks can make this take a while"],
  ["?view=threads&merge=running", "Merging into main"],
  ["?thread=memory-page-ui&review=1&merge=blocked", "Commit or stash them first", () => click("Merge…"), () => pass(500)],
  ["?thread=memory-page-ui&review=1&merge=conflict", "Ask Codex to fix it", () => click("Merge…"), () => pass(500)],
  ["?thread=memory-page-ui&review=1&merge=fails", "Merge stopped", () => click("Merge…"), () => pass(500), () => click("Merge and clean up"), () => pass(900)],
  ["?merge=failed", /Worktree manager.*Needs approval.*Memory page UIMerge failed.*Crash on start.*Stopped/, () => click("2 more need you")],
  ["?view=threads&merge=failed", /Needs you.*Worktree manager.*Memory page UI18mMerge failedCrash on start.*Working/],
  ["?thread=memory-page-ui&merge=failed", "Merge failedSee why"],
  ["?thread=memory-page-ui&review=1&merge=failed", "could not be committed.Nothing was merged. main is as it was."],
  ["?view=settings", /Start tasks by itself.*Tasks at once.*5.*Update by itself.*On this computer.*agent-coordinator\.worktrees.*Restart the coordinator/],
  ["?view=settings", /Setup command.*Files to copy.*Suggested: pnpm install and \.env, packages\/extension\/\.env\.local/],
  ["?view=settings", /Codex usage5-hour limit42% usedResets at .*Weekly limit18% usedResets on .*PlanChatGPT Plus.*Resume by itself/, () => pass(400)],
  ["?view=settings", "Asking Codex…"],
  ["?view=settings&plan=high", "93% used", () => pass(400)],
  ["?view=settings&plan=key", "no plan to show", () => pass(400)],
  ["?view=settings&plan=failed", "Codex could not say how much of your plan is used.", () => pass(400)],
  ["?thread=diff-libraries&plan=out", /Paused: You’ve hit your usage limit.*Your Codex plan has run out\. This goes on by itself when it resets, at .*Try nowDon't resume by itself/],
  ["?thread=diff-libraries&plan=wait", /Your Codex plan has run out\. It resets at .*Try nowResume when it resets/],
  ["?thread=diff-libraries&plan=unknown", /Codex's usage limit is reached\. Codex did not say when there is more\.Try now/],
  ["?view=threads&plan=out", /Paused.*Compare diff libraries.*Goes on at .*Queued.*Docs for the store.*Starts at .*, when your Codex plan resets/],
  ["?view=threads&plan=unknown", /Needs you.*Compare diff libraries.*Codex's usage limit is reached.*Queued.*Waits, as Codex's usage limit is reached/],
  ["?plan=out", /Where do things stand\?.*Your Codex plan has run out\. This goes on by itself when it resets, at .*Don't resume by itself/],
  ["?plan=unknown", /Codex's usage limit is reached\..*You’ve hit your usage limit\. Try again later\.Try now/],
  ["?view=settings&setup=saved", "Setup command"],
  ["?threads=none", /Set up each new task\?.*This first copies in \.env, packages\/extension\/\.env\.local, then runs pnpm install there with your permissions\.Use this setupNo thanks/],
  ["?view=new-thread&threads=none", /Set up each new task\?.*This first copies in \.env, packages\/extension\/\.env\.local, then runs pnpm install there with your permissions\.Use this setupNo thanks/],
  ["?thread=routing-evals&setup=running", /Write the first ten routing evals\..*Working · Setting up.*Codex starts once its copy is set up/],
  ["?thread=routing-evals&setup=failed", /Write the first ten routing evals\..*Setup did not finishThe setup command failed \(exit 1\)\.Try againStart anywayShow output/],
  ["?thread=routing-evals&setup=asks", /Set up this copy\?This task has commits of its own.*Run setupStart anyway/],
  ["?view=threads&setup=failed", /Needs you.*Routing evals.*The setup command failed/],
  ["?view=settings&codex=missing", "Start tasks by itself"],
  ["?view=settings&repo=closed", "Start tasks by itself"],
  ["?view=cleanup", "Remove 1 and free"],
  ["?view=cleanup&cleanup=none", "Nothing to clean up"],
  ["?view=memory", "suggests a change to"],
  ["?view=memory", "Cancel", () => click("Edit Goals")],
  ["?view=memory&empty=1", "Nothing here yet"],
  ["?view=memory&repo=none", "The coordinator and every task start with this"],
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
  it("saves how new worktrees are set up, and keeps what was refused in its box", async () => {
    await open("?view=settings");
    const box = (name: string) => control(name) as HTMLInputElement;
    await click("Use the suggested setup");
    expect(box("Setup command").value).toBe("pnpm install");
    expect(box("Files to copy").value).toBe(".env, packages/extension/.env.local");
    expect(text()).not.toContain("Suggested");
    await type("Files to copy", ".env, .env.locl");
    await press("Files to copy", "Enter");
    expect(text()).toContain("There is no .env.locl in this project.");
    expect(box("Files to copy").value).toBe(".env, .env.locl");
    await type("Files to copy", ".env");
    await press("Files to copy", "Enter");
    expect(useStore.getState().setup!.setup).toEqual({ command: "pnpm install", files: [".env"] });
    // The project's data moves, as with "Keep it" on this page.
    const { app, onHost } = useStore.getState();
    onHost({ type: "state", state: { ...app!, project: { ...app!.project!, root: "/elsewhere" } } });
    await pass(100);
    expect(box("Setup command").value).toBe("pnpm install");
    check();
  });

  it("goes on with a paused task, and lets the user choose whether that happens by itself", async () => {
    await open("?thread=diff-libraries&plan=out");
    await click("Don't resume by itself");
    expect(text()).toContain("It resets at");
    await click("Resume when it resets");
    expect(text()).toContain("This goes on by itself when it resets");
    await click("Try now");
    await pass(3000);
    expect(text()).toContain("You had it go on.");
    expect(text()).not.toContain("has run out");
    // The reset passes while the page is open.
    await close();
    await open("?thread=diff-libraries&plan=wait");
    await pass(60_000);
    const { app, onHost } = useStore.getState();
    const past = new Date(Date.now() - 60_000).toISOString();
    onHost({ type: "state", state: { ...app!, hold: null, threads: app!.threads.map((t) => (t.limited ? { ...t, limited: { ...t.limited, until: past } } : t)) } });
    await pass(50);
    expect(text()).toMatch(/It has reset since\.Resume/);
    // It went on, and that failed for another reason.
    const soon = new Date(Date.now() + 120_000).toISOString();
    onHost({ type: "state", state: { ...app!, hold: null, threads: app!.threads.map((t) => (t.limited ? { ...t, limited: { ...t.limited, until: soon, why: "error" }, resume: { auto: true, tries: 1 } } : t)) } });
    await pass(50);
    expect(text()).toMatch(/Going on after the usage limit did not work\. It tries again by itself at .*Try nowDon't resume by itself/);
    check();
  });

  it("says that the coordinator tries again when going on failed for another reason", async () => {
    await open("?plan=out");
    const now = new Date().toISOString();
    const add = (type: string, payload: object) => ({ v: 1, ts: now, type, payload }) as ChatEvent;
    useStore.getState().onHost({ type: "appendChat", events: [add("resumed", { by: "app" }), add("turn-complete", { status: "failed", error: "stream disconnected" })] });
    await pass(50);
    expect(text()).toMatch(/It tries again by itself at .*Don't resume by itself/);
    check();
  });

  it("goes on with the coordinator's answer after the plan ran out", async () => {
    await open("?plan=out");
    await click("Don't resume by itself");
    await click("Resume when it resets");
    await click("Try now");
    await pass(1500);
    expect(text()).toMatch(/You had the coordinator go on.*Three tasks need you/);
    check();
  });

  it("offers a setup until the user has answered, and saves only what it showed", async () => {
    const offer = "Set up each new task?";
    await open("?view=new-thread&threads=none");
    await type("What should Codex do?", "Add a restart test");
    await click("Use this setup");
    expect(text()).not.toContain(offer);
    expect(text()).toContain("New tasks get this setup. You can change it in Settings.");
    expect(useStore.getState().setup).toMatchObject({ answered: true, setup: { command: "pnpm install", files: [".env", "packages/extension/.env.local"] } });
    // What was typed is still there, and Enter starts it.
    expect(document.activeElement).toBe(control("What should Codex do?"));
    expect((control("What should Codex do?") as HTMLTextAreaElement).value).toBe("Add a restart test");
    useStore.getState().go({ at: "chat" });
    await pass(100);
    expect(text()).not.toContain(offer);
    check();

    await close();
    await open("?threads=none");
    await click("No thanks");
    expect(text()).not.toContain(offer);
    expect(text()).toContain("New tasks get no setup. You can add one in Settings.");
    expect(useStore.getState().setup).toMatchObject({ answered: true, setup: { command: "", files: [] } });
    await reopen();
    expect(text()).not.toContain(offer);
    // Another project, with more files than fit.
    const { onHost } = useStore.getState();
    const files = ["a", "b", "c", "d", "e"].map((x) => `${x}/.env`);
    onHost({ type: "setup", setup: { command: "", files: [] }, suggested: { command: "", files }, answered: false });
    await pass(20);
    expect(text()).toContain("This first copies in a/.env, b/.env, c/.env and 2 more files.Use this setup");
    onHost({ type: "setup", setup: { command: "", files: [] }, suggested: { command: "", files: [] }, answered: false });
    await pass(20);
    expect(text()).not.toContain(offer);
    // Settings still has the suggestion.
    useStore.getState().go({ at: "settings" });
    await pass(100);
    expect(text()).toContain("Suggested: pnpm install");
    check();
  });

  it("offers no setup where it would not matter, or one more thing comes first", async () => {
    const offer = "Set up each new task?";
    for (const search of ["", "?view=new-thread", "?threads=none&setup=saved", "?threads=none&codex=missing", "?view=new-thread&threads=none&codex=missing", "?view=new-thread&threads=none&repo=empty"]) {
      await open(search);
      expect(text(), search).not.toContain(offer);
      check();
      await close();
    }
    // A task without a copy of its own has nothing to set up.
    await open("?view=new-thread&threads=none");
    expect(text()).toContain(offer);
    await click("Where it works: Auto");
    await click(/^Read-only/);
    expect(text()).not.toContain(offer);
    // Such a task is not the first one that needs a setup; one with a copy is.
    await type("What should Codex do?", "Look around");
    await click("Start");
    await pass(3000);
    useStore.getState().go({ at: "chat" });
    await pass(100);
    expect(text()).toContain(offer);
    useStore.getState().go({ at: "new-thread" });
    await pass(50);
    await type("What should Codex do?", "Fix it");
    await click("Start");
    await pass(3000);
    useStore.getState().go({ at: "chat" });
    await pass(100);
    expect(text()).not.toContain(offer);
    check();
  });

  it("stops a setup, and starts the task without it", async () => {
    await open("?thread=routing-evals&setup=running");
    await click("Stop");
    expect(text()).toContain("Setup was stopped.");
    await type("Message Codex", "More");
    expect((control("Send") as HTMLButtonElement).disabled).toBe(true);
    await click("Try again");
    expect(text()).toContain("Codex starts once its copy is set up");
    expect(text()).not.toContain("Setup was stopped.");
    await click("Stop");
    expect(text()).toContain("Setup was stopped.");
    await click("Start anyway");
    await pass(200);
    expect(text()).toContain("Started without setting up its copy.");
    expect(text()).not.toContain("Setup was stopped.");
    check();
  });

  it("asks, takes a suggestion, answers an approval, reviews and merges", async () => {
    await open("?chat=empty&start=ask");
    await type("Message the coordinator", "What next?");
    await press("Message the coordinator", "Enter");
    expect(text()).toContain("Reading the project memory");
    await pass(6000);
    // The action block is for the program, not for the reader.
    expect(text()).not.toContain('"start-task"');
    await click("Start task");
    await pass(4000);
    // The strip on top says what it wants, and so does the task's card.
    expect(text()).toContain("Restart testNeeds approval");
    expect(text()).toContain("Restart testNeeds approvalWants to run pnpm test");
    await click(/^Restart test/);
    // Codex announces the command before it asks. It is not running yet.
    expect(text()).toContain("Codex wants to run this command");
    expect(text()).not.toContain("Running pnpm test");
    await click("Allow");
    expect(text()).toContain("Running pnpm test");
    await pass(6000);
    expect(text()).not.toContain("You allowed");
    await click(/^Worked for/);
    expect(text()).toContain("You allowed pnpm test");
    await click("Review and merge");
    await pass(200);
    await click("Merge…");
    await pass(500);
    // Under the task's name, all of what it was asked to do.
    expect((control("Commit message") as HTMLTextAreaElement).value).toMatch(/^Restart test\n\n\S/);
    await click("Merge and clean up");
    await pass(900);
    // Nothing is left to do there, so it goes back to where the task was opened, and says what happened.
    expect(text()).toMatch(/^HomeTasksMemory.*Restart testMerged.*Merged Restart test into main as 9c3f1d2\./);
    check();
  });

  it("shows the reply so far, once, when the sidebar is opened again in the middle of it", async () => {
    await open("?chat=empty");
    await type("Message the coordinator", "What next?");
    await click("Send");
    await pass(1700);
    expect(text()).toContain("Three tasks need you");
    await reopen();
    expect(text()).toMatch(/What next\?\d+:\d+ .MThree tasks need you/);
    expect(text().match(/Three tasks need you/g)).toHaveLength(1);
    await click("Tasks");
    await click("Home");
    await pass(200);
    expect(text().match(/Three tasks need you/g)).toHaveLength(1);
    await pass(6000);
    expect(text().match(/Three tasks need you/g)).toHaveLength(1);
    expect(text()).toContain("nothing covers a torn last line yet.");
    expect(document.querySelectorAll(".taken")).toHaveLength(1);
    check();
  });

  it("starts the work itself, hears that it is done, and takes back what it remembered", async () => {
    await open("?chat=empty&threads=none");
    await type("Message the coordinator", "Add a restart test");
    await click("Send");
    await pass(9000);
    expect(controls()).not.toContain("Start task");
    expect(text()).toContain("Restart testNeeds approvalWants to run pnpm test");
    await click(/^Restart test/);
    await click("Allow");
    await click("Back to Home");
    await pass(7000);
    expect(text()).toMatch(/Restart test finished.*ready for you to review.*Restart testReady to review1 file.*Review and merge.*Added to Decisions: Every write to disk is atomic/);
    // The task has two cards by now. Only the last one asks for something.
    expect(document.querySelectorAll(".taken")).toHaveLength(2);
    expect(controls().filter((name) => name === "Review and merge")).toHaveLength(1);
    await click("Undo the change to Decisions");
    await pass(50);
    expect(text()).toContain("Took back the change to Decisions");
    expect(controls()).not.toContain("Undo the change to Decisions");
    // Opened from Home, so one step back is Home. Asking for changes still leads to the task.
    await click("Review and merge");
    await click("Back to Home");
    await click("Review and merge");
    await pass(200);
    await click("Ask for changes");
    expect(controls()).toContain("Message Codex");
    await click("Back to Home");
    check();
  });

  it("takes a message in the middle of an answer, and passes it on after that", async () => {
    await open("?chat=empty&start=ask");
    await type("Message the coordinator", "What next?");
    await click("Send");
    expect(controls()).toContain("Stop");
    await type("Message the coordinator", "Also check the docs");
    await click("Send");
    expect(text()).toContain("Sent. It is next for the coordinator.");
    // Nothing more to send, so the button is Stop again.
    expect(controls()).toContain("Stop");
    await pass(7000);
    expect((control("Message the coordinator") as HTMLTextAreaElement).value).toBe("");
    expect(document.querySelectorAll(".msg")).toHaveLength(2);
    check();
  });

  it("stops a reply and dismisses a suggestion", async () => {
    await open("");
    await click("Dismiss");
    expect(text()).not.toContain("Routing evals");
    await type("Message the coordinator", "What next?");
    await click("Send");
    await click("Stop");
    expect(text()).toContain("Stopped.");
    check();
  });

  it("starts a queued task now when the user does not want to wait", async () => {
    await open("?thread=store-docs");
    await click("Start now");
    expect(text()).not.toContain("Queued.");
    expect(marks()[0]).toBe("Working");
    await pass(4000);
    expect(text().match(/Write docs for the store/g)).toHaveLength(1);
    check();
  });

  it("takes back a queued message into the box, and sends it from there", async () => {
    await open("?thread=store-docs");
    const box = () => (control("Message Codex") as HTMLTextAreaElement).value;
    await click("Take back");
    expect(box()).toMatch(/^Write docs for the store/);
    expect(document.activeElement).toBe(control("Message Codex"));
    expect(text()).not.toMatch(/Queued\.|Take back|From the coordinator/);
    expect(marks()[0]).toBe("Not started");
    await click("Send");
    await pass(4000);
    expect(box()).toBe("");
    expect(text().match(/Write docs for the store/g)).toHaveLength(1);
    check();
  });

  it("shows and takes back what the coordinator has for a task at work", async () => {
    await open("?thread=event-log-store&queue=next");
    expect(text()).toMatch(/Working for.*From the coordinator · Waits until Codex is doneCover the truncated last line in a test too\.Take back/);
    await click("Take back");
    expect(text()).not.toContain("Waits until Codex is done");
    expect((control("Message Codex") as HTMLTextAreaElement).value).toBe("Cover the truncated last line in a test too.");
    expect(marks()[0]).toBe("Working");
    check();
  });

  it("asks nothing more about a setup once its message was taken back", async () => {
    await open("?thread=routing-evals&setup=failed");
    await click("Take back");
    expect(text()).not.toMatch(/Setup did not finish|Codex starts once/);
    expect((control("Send") as HTMLButtonElement).disabled).toBe(false);
    check();
  });

  it("has nothing to review in a task that was not started, whatever its setup left behind", async () => {
    await open("?thread=routing-evals&setup=failed");
    await click("Take back");
    useStore.setState((s) => ({ app: { ...s.app!, stats: { ...s.app!.stats, "routing-evals": { files: 1, added: 1, removed: 0 } } } }));
    await pass(20);
    expect(text()).not.toMatch(/Review and merge|1 file/);
    check();
  });

  it("keeps a message in sight while its agent starts, without a way to take it back", async () => {
    await open("?thread=store-docs");
    useStore.setState((s) => ({ live: { ...s.live, "store-docs": { text: {}, activity: "Starting Codex" } } }));
    await pass(20);
    expect(text()).toContain("Write docs for the store");
    expect(text()).not.toMatch(/Take back|Queued\.|Start now/);
    check();
  });

  it("offers it only where the message can still be taken back", async () => {
    await open("?thread=routing-evals&setup=running");
    expect(text()).toContain("Write the first ten routing evals.");
    expect(text()).not.toContain("Take back");
    await close();
    await open("?thread=store-docs");
    useStore.setState((s) => ({ app: { ...s.app!, elsewhere: ["store-docs"] } }));
    await pass(20);
    expect(text()).not.toContain("Take back");
    check();
  });

  it("changes every setting where it is, and starts the coordinator afresh", async () => {
    await open("?view=settings");
    const settings = () => useStore.getState().app!.settings;
    await click("Start tasks by itself");
    await click("Update by itself");
    await click("Remove after merging");
    await click("More tasks at once");
    expect(settings()).toMatchObject({ startTasks: false, autoMemory: false, removeAfterMerge: false, tasksAtOnce: 6 });
    for (let i = 0; i < 12; i++) await click("More tasks at once");
    expect(settings().tasksAtOnce).toBe(10);
    for (let i = 0; i < 12; i++) await click("Fewer tasks at once");
    expect(settings().tasksAtOnce).toBe(1);
    await click("Keep the memory: On this computer");
    await click(/^In the repo/);
    expect(controls()).toContain("Keep the memory: In the repo");
    await click("Restart");
    await pass(400);
    expect(controls()).toContain("Restarted");
    await click("Theme: Auto");
    await click("Nord");
    expect(settings().theme).toBe("nord");
    expect(document.body.dataset.look).toBe("nord");
    await click("Theme: Nord");
    await click(/^Auto/);
    expect(document.body.dataset.look).toBe("auto");
    await click("Back to Home");
    expect(text()).toContain("The coordinator was restarted");
    check();
  });

  it("moves through the themes by row and by column", async () => {
    // Three to a row, as in a sidebar of the usual width. This DOM has no layout of its own.
    vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
      return Math.floor([...(this.parentElement?.children ?? [])].indexOf(this) / 3) * 60;
    });
    await open("?view=settings");
    await click("Theme: Auto");
    await click("Dark");
    await click("Theme: Dark");
    const at = () => nameOf(document.activeElement!);
    const seen = [at()];
    for (const key of ["ArrowDown", "ArrowDown", "ArrowUp", "ArrowUp", "ArrowLeft", "ArrowRight", "ArrowRight", "End", "ArrowRight", "ArrowLeft", "Home"]) {
      await press(at(), key);
      seen.push(at());
    }
    expect(seen).toEqual(["Dark", "Dracula", "Auto", "Dracula", "Dark", "Paper", "Dark", "Midnight", "Solarized", "Auto", "Solarized", "Auto"]);
    expect(control("Dark").getAttribute("aria-checked")).toBe("true");
    check();
  });

  it("shows where the keyboard is among the themes, also on one that is not in use", async () => {
    const style = document.head.appendChild(document.createElement("style"));
    style.textContent = readFileSync("src/styles.css", "utf8");
    try {
      await open("?view=settings");
      await click("Theme: Auto");
      await press("Auto", "ArrowRight");
      expect(nameOf(document.activeElement!)).toBe("Light");
      expect(getComputedStyle(document.activeElement!).outline).toContain("solid");
      check();
    } finally {
      style.remove();
    }
  });

  it("starts a task in one step, renames, archives and restores it", async () => {
    await open("?view=new-thread");
    await type("What should Codex do?", "Add a restart test");
    await press("What should Codex do?", "Enter");
    await pass(5000);
    expect(text()).toContain("Add a restart testac/add-a-restart-test");
    await click("Deny");
    await pass(4000);
    await click("More actions");
    await click("Rename");
    await type("Task name", "Torn lines");
    await press("Task name", "Enter");
    expect(text()).toContain("Renamed to “Torn lines”.");
    await click("More actions");
    await click("Archive");
    await click("Restore");
    await pass(600);
    expect(text()).toContain("Restored.");
    check();
  });

  const group = (name: string) => document.querySelector(`section[aria-label="${name}"]`)?.textContent ?? "";
  const focused = () => (document.activeElement as HTMLElement).dataset.task;
  const rightClick = async (id: string) => {
    const ok = document.querySelector(`[data-task="${id}"]`)!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }));
    expect(ok, "VS Code's own menu stays away").toBe(false);
    await pass(20);
    return [...document.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent);
  };

  it("restores the merge diagnostic when marking a task done is undone", async () => {
    await open("?view=threads&merge=failed");
    await rightClick("memory-page-ui");
    await click("Mark as done");
    await pass(200);
    expect(text()).not.toContain("Merge failed");
    await click("Undo");
    await pass(200);
    expect(group("Needs you")).toContain("Merge failed");
    await click(/^Memory page UI/);
    await click("See why");
    expect(text()).toContain("could not be committed");
  });

  it("leaves what a setup asks to the task's own page", async () => {
    await open("?view=threads&setup=asks");
    const items = await rightClick("routing-evals");
    expect(items).toContain("Rename");
    expect(items).not.toContain("Start now");
    check();
  });

  it("settles a task from the list, and takes it back", async () => {
    await open("?view=threads");
    expect(group("Needs you")).toContain("Memory page UI");
    expect(await rightClick("memory-page-ui")).toEqual(["Review and merge", "Mark as done", "Rename", "Open its copy in a new window", "Open a terminal here", "Archive", "Discard…"]);
    await click("Mark as done");
    await pass(200);
    expect(group("Needs you")).not.toContain("Memory page UI");
    expect(group("Done")).toMatch(/Memory page UInow4 files not merged/);
    expect(focused()).toBeTruthy();
    await click("Undo");
    await pass(200);
    expect(group("Needs you")).toContain("Memory page UI");
    expect(text()).not.toContain("Marked Memory page UI as done.");
    // The button on the row does the same.
    await click("Mark as done: Memory page UI");
    await pass(200);
    expect(await rightClick("memory-page-ui")).toContain("Mark as not done");
    await click("Mark as not done");
    await pass(200);
    expect(group("Needs you")).toContain("Memory page UI");
    check();
  });

  it("archives a task from the list, and takes it back", async () => {
    await open("?view=threads");
    await click("Archive: Routing evals");
    await pass(600);
    expect(group("Done")).not.toContain("Routing evals");
    expect(text()).toContain("Archived Routing evals.");
    // The keyboard goes on from the task that took its place.
    expect(focused()).toBe("unsafe-writes");
    await click("Undo");
    await pass(600);
    expect(group("Done")).toContain("Routing evals");
    await click(/^Archived \(/);
    await click("Restore: Old sketch");
    await pass(600);
    expect(group("Done")).toContain("Old sketch");
    check();
  });

  it("offers only what a task can do now", async () => {
    await open("?view=threads");
    expect(await rightClick("worktree-manager")).toEqual(["Stop", "Rename", "Open its copy in a new window", "Open a terminal here"]);
    await press("Stop", "Escape");
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(focused()).toBe("worktree-manager");
    expect(await rightClick("store-docs")).toEqual(["Start now", "Rename", "Archive"]);
    await click("Rename");
    await type("Task name", "Store docs");
    await press("Task name", "Enter");
    await pass(200);
    expect(text()).toContain("Store docs");
    check();
  });

  it("copies a message as it was written", async () => {
    await open("?thread=memory-page-ui");
    const write = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: write } });
    try {
      // The last one is the answer.
      await click("Copy message");
      expect(write.mock.calls[0]?.[0]).toContain("I added `listWorktrees` to the git client:\n\n- It reads");
      expect(controls()).toContain("Copied");
      await pass(1600);
      expect(controls()).not.toContain("Copied");
    } finally {
      vi.unstubAllGlobals();
    }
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
    expect(text()).toContain("Merged Memory page UI into main");
    check();
  });

  it("draws the changes, and opens what is clicked in the diff editor", async () => {
    await open("?thread=memory-page-ui&review=1");
    // Real time: the drawing code and its grammars load on their own.
    const line = await vi.waitFor(async () => {
      await pass(50);
      const lines = document.querySelector("diffs-container")?.shadowRoot?.querySelectorAll('[data-line="45"]') ?? [];
      const found = [...lines].find((l) => l.textContent.includes("listWorktrees"));
      if (!found) throw new Error("not drawn yet");
      return found;
    }, 15_000);
    const asked = vi.mocked(console.info);
    asked.mockClear();
    line.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true }));
    await click(/^Open .*git\.ts in the diff editor$/);
    await click("Open all changes in the editor");
    const path = "packages/core/src/node/git.ts";
    expect(asked.mock.calls.map((c) => c.at(-1))).toEqual([
      { type: "openDiffFile", id: "memory-page-ui", path, line: 45 },
      { type: "openDiffFile", id: "memory-page-ui", path },
      { type: "openDiff", id: "memory-page-ui" },
    ]);
    check();
  }, 20_000);

  it("opens a file the thread edited from its log", async () => {
    await open("?thread=memory-page-ui");
    await click(/^Worked for/);
    const asked = vi.mocked(console.info);
    asked.mockClear();
    await click(/^Open .* in the diff editor$/);
    expect(asked.mock.calls[0]?.at(-1)).toMatchObject({ type: "openDiffFile", id: "memory-page-ui" });
    check();
  });

  it("keeps a memory change among the suggestions until it is answered", async () => {
    await open("");
    expect(text()).toContain("Change Decisions in memory");
    await click("See the change");
    await click("Accept");
    await click("Home");
    await pass(100);
    expect(text()).toContain("Added to Open questions: May the coordinator start turns itself?");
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

  it("closes the box of a saved section also when its own text stayed the same", async () => {
    await open("?view=memory");
    await click("Edit Goals");
    await type("Goals text", `${(control("Goals text") as HTMLTextAreaElement).value}\n## Later\n- More`);
    await click("Save");
    expect(control("Edit Goals")).not.toBeNull();
    expect(() => control("Goals text")).toThrow();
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
    await click("Tasks");
    await click("Clean up…");
    await pass(200);
    await click(/^Remove 1/);
    await pass(700);
    expect(text()).not.toContain("Routing evals");
    check();
  });
});

/** The names of everything that can be pressed or typed in. */
const controls = () => [...document.querySelectorAll("button, input, textarea, summary")].map(nameOf);
const marks = () => [...document.querySelectorAll('.ring')].map(nameOf);
/** What the menu at the top of a thread offers. */
async function menu(): Promise<(string | null)[]> {
  await click("More actions");
  const items = [...document.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent);
  await click("More actions");
  return items;
}

describe("a merge that takes a while", () => {
  const sheet = () => document.querySelector("dialog");
  const start = async () => {
    await open("?thread=memory-page-ui&review=1&merge=slow");
    await click("Merge…");
    await pass(500);
    await click("Merge and clean up");
    await pass(200);
  };

  it("keeps its sheet open, and offers no way out that would not be one", async () => {
    await start();
    expect(sheet()?.textContent).toMatch(/^Merge into mainMerging…Commit hooks can/);
    expect(sheet()?.querySelectorAll("button, input, textarea")).toHaveLength(0);
    expect(document.activeElement).toBe(sheet());
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    // Also when the keyboard has left the sheet, which has nothing in it to go to.
    document.body.dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(true);
    sheet()!.click();
    await pass(100);
    expect(sheet()?.open).toBe(true);
    await pass(8000);
    expect(sheet()).toBeNull();
    expect(text()).toContain("Merged Memory page UI into main");
    await click("Memory");
    expect(text()).not.toContain("Merged Memory page UI");
    check();
  });

  it("still closes on Cancel, Escape and a click outside before it runs", async () => {
    await open("?thread=memory-page-ui&review=1");
    for (const leave of [
      () => click("Cancel"),
      async () => sheet()!.click(),
      async () => {
        const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
        sheet()!.dispatchEvent(escape);
        // What a browser does with an Escape nobody stopped.
        if (!escape.defaultPrevented) sheet()!.close();
      },
    ]) {
      await click("Merge…");
      await pass(500);
      expect(sheet()?.open).toBe(true);
      await leave();
      await pass(50);
      expect(sheet()).toBeNull();
    }
    check();
  });

  it("comes back with what was typed when the merge could not run", async () => {
    await open("?thread=memory-page-ui&review=1&merge=slow");
    await click("Merge…");
    await pass(500);
    await type("Commit message", "List worktrees");
    await click("Merge and clean up");
    await pass(200);
    const { app, onHost } = useStore.getState();
    onHost({ type: "state", state: { ...app!, merging: [] } });
    onHost({ type: "error", message: "git is busy." });
    await pass(50);
    expect(sheet()?.textContent).toContain("git is busy.");
    expect((control("Commit message") as HTMLTextAreaElement).value).toBe("List worktrees");
    expect((control("Merge and clean up") as HTMLButtonElement).disabled).toBe(false);
    check();
  });

  it("says so on a page that is opened in the middle of it, and offers nothing that is settled", async () => {
    await start();
    await reopen();
    expect(text()).toContain("Merging…");
    expect(marks()).toEqual(["Working", "Working"]);
    expect(controls().filter((name) => /^(Merge|Ask for changes)/.test(name))).toEqual([]);
    await click("Back to the task");
    expect(text()).toContain("Merging…");
    expect(controls()).not.toContain("Message Codex");
    expect(await menu()).toEqual(["Rename", "Open its copy in a new window", "Open a terminal here"]);
    await click("Back to tasks");
    expect(text()).toContain("Memory page UI18mMerging into main");
    expect(text()).not.toContain("to review");
    await pass(8000);
    await click("Archived (3)");
    expect(text()).toMatch(/Memory page UInowMerged into main/);
    check();
  });
});

describe("a merge that failed", () => {
  const merge = async () => {
    await click("Merge…");
    await pass(500);
    await click("Merge and clean up");
    await pass(900);
  };
  const card = () => document.querySelector<HTMLElement>('[role="alert"] .card');
  /** The host sends its state with this failure in it. */
  const fail = async (failure: Partial<MergeFailure>) => {
    const { app, onHost } = useStore.getState();
    const failed = { ok: false as const, message: "Git stopped the merge.", output: null, conflicts: [], ...failure };
    onHost({ type: "state", state: { ...app!, mergeFailed: { "memory-page-ui": failed } } });
    await pass(50);
  };
  const box = () => (control("Message Codex") as HTMLTextAreaElement).value;

  it("says what a hook printed, takes the keyboard there, and hands it to Codex", async () => {
    await open("?thread=memory-page-ui&review=1&merge=refused");
    await merge();
    expect(document.querySelector("dialog")).toBeNull();
    expect(document.activeElement).toBe(card());
    const output = card()!.querySelector(".well")!.textContent!;
    expect(output.split("\n")).toHaveLength(59);
    // The next step is the fix, so the same merge again is not the main one.
    expect(document.querySelectorAll(".btn:not(.btn-secondary, .btn-quiet)")).toHaveLength(1);
    expect(marks()).toEqual(["Merge failed"]);
    // A second try starts without the first one's failure, and ends in its own.
    await click("Merge…");
    await pass(500);
    await click("Merge and clean up");
    await pass(200);
    expect(document.querySelector("dialog")).not.toBeNull();
    expect(card()).toBeNull();
    await pass(700);
    expect(document.activeElement).toBe(card());

    await click("Ask Codex to fix it");
    expect(box()).toBe(`This branch could not be merged into main. The task's changes could not be committed. Fix what caused it. The output:\n\n${output}`);
    const message = control("Message Codex") as HTMLTextAreaElement;
    expect(document.activeElement).toBe(message);
    expect(message.selectionStart).toBe(message.value.length);
    // Sending it is the next step now.
    expect(control("See why").className).toContain("btn-secondary");
    // Asking twice does not say it twice.
    const asked = box();
    await click("See why");
    await click("Ask Codex to fix it");
    expect(box()).toBe(asked);
    await click("Send");
    await pass(6000);
    expect(text()).not.toContain("Merge failed");
    check();
  });

  it("is still there for a user who left while it ran, one step away from the thread", async () => {
    await open("?thread=memory-page-ui&review=1&merge=refused");
    await click("Merge…");
    await pass(500);
    await click("Merge and clean up");
    await reopen();
    await click("Back to the task");
    await click("Back to tasks");
    await pass(900);
    expect(text()).toContain("Merge failed");
    await click(/^Memory page UI/);
    await click("See why");
    expect(card()).not.toBeNull();
    await click("Back to the task");
    await click("Back to tasks");
    await click("Home");
    await click("2 more need you");
    await click(/^Memory page UI/);
    expect(document.activeElement).toBe(card());
    check();
  });

  it("asks Codex only for what it can fix, and with the end of a very long output", async () => {
    await open("?thread=memory-page-ui&review=1");
    await fail({ message: "main has changes that are not committed. Commit or stash them first." });
    expect(card()!.querySelector("strong")!.textContent).toBe("main has changes that are not committed.");
    expect(card()!.textContent).toContain("Nothing was merged. main is as it was.Commit or stash them first.");
    expect(controls()).not.toContain("Ask Codex to fix it");
    await fail({ message: "Merge stopped: 2 conflicts with main.", conflicts: ["a.ts", "b.ts"] });
    expect(controls()).toContain("Ask Codex to fix it");
    await click("Ask Codex to fix it");
    await pass(300);
    // It is under way at once, with nothing to send first.
    expect(text()).toContain("main has been merged into this task");
    expect(box()).toBe("");
    await pass(6000);
    await open("?thread=memory-page-ui&review=1");
    await fail({ output: `${"a line of output\n".repeat(2000)}2000 problems` });
    await click("Ask Codex to fix it");
    expect(box().length).toBeLessThan(10_200);
    expect(box()).toMatch(/The output:\n\n…\na line of output\n[^]*\n2000 problems$/);
    check();
  });
});

describe("a page that is there before it has the keyboard", () => {
  /** VS Code runs a command that opens a page, and gives this window the focus after that. */
  const away = () => vi.spyOn(document, "hasFocus").mockReturnValue(false);
  const arrive = async () => {
    vi.mocked(document.hasFocus).mockReturnValue(true);
    window.dispatchEvent(new Event("focus"));
    await pass(20);
  };
  const newThread = async () => {
    useStore.getState().onHost({ type: "navigate", view: "new-thread" });
    await pass(50);
  };

  it.each(["", "?view=threads", "?view=new-thread", "?thread=memory-page-ui&review=1"])("puts it in the task box once the window gets it, from %s", async (from) => {
    away();
    await open(from);
    await newThread();
    expect(document.activeElement).toBe(document.body);
    await arrive();
    expect(document.activeElement).toBe(control("What should Codex do?"));
    check();
  });

  it("asks for it when the user asked for the page, and for nothing else", async () => {
    away();
    const focus = vi.spyOn(window, "focus");
    await open("?view=threads");
    useStore.getState().onHost({ type: "openThread", id: "memory-page-ui" });
    await pass(50);
    expect(focus).not.toHaveBeenCalled();
    await newThread();
    expect(focus).toHaveBeenCalledTimes(1);
    check();
  });

  it.each([
    ["", { type: "navigate", view: "chat" }, "Message the coordinator"],
    ["?view=threads", { type: "navigate", view: "new-thread" }, "What should Codex do?"],
    ["?view=threads", { type: "openThread", id: "memory-page-ui" }, "Message Codex"],
  ] as const)("goes on where a half-written message ends, from %s with %o", async (from, message, name) => {
    for (const late of [false, true]) {
      if (late) away();
      await open(from);
      for (const box of [CHAT_BOX, TASK_BOX, threadBox("memory-page-ui")]) useStore.getState().setDraft(box, "Also check the docs");
      useStore.getState().onHost(message);
      await pass(50);
      if (late) await arrive();
      const box = control(name) as HTMLTextAreaElement;
      expect(document.activeElement).toBe(box);
      expect([box.selectionStart, box.selectionEnd]).toEqual([19, 19]);
      check();
    }
  });

  it("opens the reason when a failed merge is opened from its notification", async () => {
    await open("?view=threads&merge=failed");
    useStore.getState().onHost({ type: "openThread", id: "memory-page-ui", review: true });
    await pass(50);
    expect(document.body.textContent).toContain("Nothing was merged. main is as it was.");
    check();
  });

  it("leaves it where the user is already, and asks only once", async () => {
    away();
    await open("?view=new-thread");
    const place = control("Where it works: Auto");
    place.focus();
    await arrive();
    expect(document.activeElement).toBe(place);
    (document.activeElement as HTMLElement).blur();
    window.dispatchEvent(new Event("focus"));
    expect(document.activeElement).toBe(document.body);
    check();
  });

  it("does the same for the chat, an approval and what came of a merge", async () => {
    away();
    await open("");
    await arrive();
    expect(document.activeElement).toBe(control("Message the coordinator"));
    await close();
    away();
    await open("?thread=worktree-manager");
    await arrive();
    expect(nameOf(document.activeElement!)).toBe("Approval needed");
    await close();
    // The user types in the editor while the hook runs, and is not taken away from there.
    await open("?thread=memory-page-ui&review=1&merge=refused");
    await click("Merge…");
    await pass(500);
    await click("Merge and clean up");
    away();
    await pass(900);
    expect(text()).toContain("Nothing was merged.");
    expect(document.activeElement).toBe(document.body);
    await arrive();
    expect(document.activeElement!.textContent).toContain("Nothing was merged.");
    check();
  });
});

describe("what is left of a thread", () => {
  it("offers Discard only while there is something to discard", async () => {
    await open("?thread=mcp-spike");
    expect(await menu()).toEqual(["Rename"]);
    await close();
    await open("?thread=old-sketch");
    expect(await menu()).toContain("Discard…");
    await click("More actions");
    await click("Discard…");
    await pass(100);
    expect(text()).toContain("Discarded. Only its history is left.");
    expect(await menu()).toEqual(["Rename"]);
    check();
  });

  it("asks what comes of a queued task once the one it builds on was discarded", async () => {
    await open("?thread=memory-page-ui");
    await click("More actions");
    await click("Discard…");
    await pass(100);
    await click("Back to tasks");
    const needs = document.querySelector('section[aria-label="Needs you"]')!;
    expect(needs.textContent).toMatch(/Docs for the store.*You discarded Memory page UI/);
    expect(document.querySelector('section[aria-label="Queued"]')).toBeNull();
    // It has not begun, so there is nothing to mark as done.
    expect(controls()).not.toContain("Mark as done: Docs for the store");
    document.querySelector('[data-task="store-docs"]')!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }));
    await pass(20);
    expect([...document.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent)).toEqual(["Start anyway", "Rename", "Archive"]);
    await press("Rename", "Escape");
    await click(/^Docs for the store/);
    expect(text()).toContain("You discarded Memory page UI, and this task builds on it. Start it anyway, or archive it.");
    expect(text()).not.toContain("Queued.");
    check();
    await click("Start anyway");
    expect(marks()[0]).toBe("Working");
    expect(text()).not.toContain("You discarded");
    check();
  });

  it("points to a new task when a merged copy was kept", async () => {
    await open("?thread=memory-page-ui&review=1");
    await click("Merge…");
    await pass(500);
    await click(/^Clean up after merge/);
    await click("Merge");
    await pass(900);
    expect(controls()).not.toContain("Ask for changes");
    await click("Back to the task");
    expect(controls()).not.toContain("Message Codex");
    await click("New task");
    expect(text()).toContain("New task");
  });

  it("calls a merged thread merged, also after the rest of it was discarded", async () => {
    await open("?thread=memory-page-ui&review=1");
    await click("Merge…");
    await pass(500);
    await click(/^Clean up after merge/);
    await click("Merge");
    await pass(900);
    await click("Back to the task");
    await click("More actions");
    await click("Discard…");
    await pass(100);
    expect(text()).toContain("Merged into main as 9c3f1d2");
    expect(text()).not.toMatch(/Discarded|Archived/);
    await click("Back to tasks");
    await click("Archived (3)");
    expect(text()).toContain("Memory page UInowMerged into main");
    check();
  });

  it("says once that a merged thread is finished", async () => {
    await open("?thread=mcp-spike");
    expect(text()).toContain("Merged into main as 1a2b3c4 (4 files).Cleaned up. Only its history is left.");
    check();
  });
});

it("opens a memory section where its text ends, and a new one ready to type in", async () => {
  await open("?view=memory");
  await click("Edit Goals");
  const goals = control("Goals text") as HTMLTextAreaElement;
  expect(document.activeElement).toBe(goals);
  expect([goals.selectionStart, goals.selectionEnd]).toEqual([goals.value.length, goals.value.length]);
  await type("New section heading", "Risks");
  await click("Add");
  await pass(50);
  expect(document.activeElement).toBe(control("Risks text"));
  await type("Risks text", "- One");
  await click("Save");
  expect(text()).toContain("One");
  // A heading that is taken is refused, and the section that has it stays as it is.
  await type("New section heading", "Decisions");
  await click("Add");
  await pass(50);
  expect(text()).toContain("There is already a section called Decisions.");
  expect(controls()).not.toContain("Decisions text");
  check();
});

it.each([
  ["?repo=closed", "Open Folder"],
  ["?repo=none", "Initialize Repository"],
  ["?repo=none&view=threads", "Initialize Repository"],
])("%s offers one way on: %s", async (search, button) => {
  await open(search);
  expect(document.querySelectorAll("main button")).toHaveLength(1);
  await click(button);
  expect(controls()).not.toContain(button);
  check();
});

describe("a repository without a commit", () => {
  const why = "Tasks start from a commit, and this repository has none yet.";
  const off = (name: string) => (control(name) as HTMLButtonElement).disabled;

  it("says so before a task is written, and starts none until there is a commit", async () => {
    await open("?view=new-thread&repo=empty");
    expect(text()).toMatch(new RegExp(`${why}Open Source Control.*What should Codex do\\?`));
    await type("What should Codex do?", "Set it up");
    await press("What should Codex do?", "Enter");
    expect(off("Start")).toBe(true);
    expect(text()).toContain("What should Codex do?");
    // The host sees the first commit by itself.
    await click("Open Source Control");
    expect(text()).not.toContain(why);
    expect((control("What should Codex do?") as HTMLTextAreaElement).value).toBe("Set it up");
    expect(off("Start")).toBe(false);
    check();
  });

  it("offers the commit instead of a new thread", async () => {
    await open("?view=threads&repo=empty");
    expect(text()).toContain(why);
    expect(controls()).not.toContain("New task");
    await click("Open Source Control");
    expect(controls()).toContain("New task");
    check();
  });

  it("holds back what a suggestion would start, and nothing else in the chat", async () => {
    await open("?repo=empty&chat=empty");
    expect(text()).not.toContain(why);
    await type("Message the coordinator", "What next?");
    await click("Send");
    await pass(6000);
    expect(text()).toContain(why);
    expect(off("Start task")).toBe(true);
    expect(off("Dismiss")).toBe(false);
    await type("Message the coordinator", "And then?");
    expect(off("Send")).toBe(false);
    await click("Open Source Control");
    expect(text()).not.toContain(why);
    expect(off("Start task")).toBe(false);
    check();
  });
});

it("shows a thread that broke as a problem, not as one to review", async () => {
  await open("");
  expect(text()).not.toContain("Crash on start when the log folder is missing");
  await click("2 more need you");
  expect(text()).toContain("Crash on start when the log folder is missingStopped");
  expect(marks().slice(0, 3)).toEqual(["Needs you", "Stopped", "Needs you"]);
  await click("Tasks");
  expect(marks().slice(0, 3)).toEqual(["Needs you", "Stopped", "Needs you"]);
  await click(/^Crash on start/);
  expect(marks()[0]).toBe("Stopped");
  check();
});

it("comes back to where the user was on Home and in the list", async () => {
  const at = () => document.querySelector(".scroll")!;
  const scroll = async (to: number) => {
    at().scrollTop = to;
    at().dispatchEvent(new Event("scroll"));
    await pass(20);
  };
  await open("?view=threads&threads=many");
  await scroll(120);
  await click(/^Small task number 5/);
  await click("Back to tasks");
  expect(at().scrollTop).toBe(120);
  // The keyboard goes on from the task that was open.
  expect(nameOf(document.activeElement!)).toMatch(/^Small task number 5/);
  await click("Memory");
  await click("Tasks");
  expect(at().scrollTop).toBe(120);
  check();
});

it("goes back from New task to the page it was opened on, and from its task too", async () => {
  await open("");
  useStore.getState().onHost({ type: "navigate", view: "new-thread" });
  await pass(50);
  await click("Back to Home");
  useStore.getState().onHost({ type: "navigate", view: "new-thread" });
  await pass(50);
  await type("What should Codex do?", "Add a restart test");
  await click("Start");
  await pass(900);
  await click("Back to Home");
  check();
});

it("says each thing about a task once on Home", async () => {
  await open("?chat=news");
  // Its card with the button is in the newest reply, so the line on top is for the others.
  const strip = () => document.querySelector(".needs-you")!.textContent;
  expect(strip()).not.toContain("Memory page UI");
  expect(controls().filter((name) => name === "Review and merge")).toHaveLength(1);
  expect(text().match(/4 files/g)).toHaveLength(1);
  // One that only had something to tell is a line that leads to it, not a card again.
  expect(text().match(/Find other unsafe writes/g)).toHaveLength(2);
  await click("Find other unsafe writes finished");
  expect(text()).toContain("Read-only");
  check();
});

it("leads from what the clean-up keeps to its thread", async () => {
  await open("?view=cleanup");
  expect(text()).toContain("Kept: 2 uncommitted files.");
  expect(document.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
  expect(controls()).toContain("Settings");
  await click("Open task");
  expect(text()).toContain("Archived. Its copy is kept.");
  check();
});

it("shows a thread as working while its agent starts", async () => {
  await open("?view=new-thread");
  await type("What should Codex do?", "Add a restart test");
  await click("Start");
  await pass(900);
  expect(text()).toContain("Starting Codex");
  expect(marks()[0]).toBe("Working");
  await type("Message Codex", "And one more thing");
  expect((control("Send") as HTMLButtonElement).disabled).toBe(true);
  await click("Back to tasks");
  expect(text()).toContain("Working · 3 of 5Add a restart testnowStarting Codex");
  await pass(3000);
  expect(text()).toContain("Add a restart testnowWants to run pnpm test");
  check();
});

it("tells a screen reader how an answer ended", async () => {
  const heard = () => document.querySelector('.follow [role="status"]')?.textContent;
  await open("?chat=empty");
  const ask = async (question: string) => {
    await type("Message the coordinator", question);
    await click("Send");
    expect(heard()).toBe("The coordinator is answering.");
  };
  await ask("What next?");
  await click("Stop");
  expect(heard()).toBe("The coordinator was stopped.");
  await ask("What next?");
  await pass(9000);
  expect(heard()).toBe("The coordinator has answered.");
  await ask("Please fail");
  await pass(2000);
  expect(heard()).toBe("The coordinator could not answer.");
});

it("leaves out what does not matter yet", async () => {
  await open("?thread=memory-page-ui");
  // VS Code has a "+" above the sidebar. An empty page still says how to start.
  await open("?view=threads");
  expect(controls()).not.toContain("New task");
  await close();
  await open("?view=threads&threads=none");
  expect(controls()).toContain("New task");
  check();
});

it("picks a model for the coordinator, for one thread, and for a new task", async () => {
  const shown = () => nameOf(control(/^Model: /));
  const picked = () => [...document.querySelectorAll('[aria-checked="true"]')].map((el) => el.textContent);
  const reasoning = () => (control("Reasoning") as HTMLInputElement).getAttribute("aria-valuetext");
  /** Lets go of the slider at a stop. Until then nothing is saved. */
  const slide = async (stop: number) => {
    await type("Reasoning", String(stop));
    control("Reasoning").dispatchEvent(new Event("change", { bubbles: true }));
    await pass(50);
  };
  await open("?chat=empty");
  expect(shown()).toBe("Model: GPT-6.3-Astra, High reasoning");
  await click(/^Model: /);
  expect([picked(), reasoning()]).toEqual([["GPT-6.3-Astra Default"], "High"]);
  expect(document.activeElement?.textContent).toBe("GPT-6.3-Astra Default");
  await type("Reasoning", "3");
  expect([reasoning(), shown()]).toEqual(["Extra high", "Model: GPT-6.3-Astra, High reasoning"]);
  await slide(4);
  expect(shown()).toBe("Model: GPT-6.3-Astra, Max reasoning");
  // This one cannot think that hard, so it goes back to its own default. The menu is still open.
  await click("GPT-6-Luna");
  expect(shown()).toBe("Model: GPT-6-Luna, Medium reasoning");
  expect([picked(), reasoning()]).toEqual([["GPT-6-Luna"], "Medium"]);
  await press("Reasoning", "Escape");
  expect(picked()).toEqual([]);
  expect(document.activeElement).toBe(control(/^Model: /));

  await close();
  await open("?thread=memory-page-ui");
  await click(/^Model: /);
  await click("GPT-6.2-Sol");
  expect(shown()).toBe("Model: GPT-6.2-Sol, Low reasoning");
  await click("GPT-6.3-Astra Default");
  expect(useStore.getState().app?.threads.find((t) => t.id === "memory-page-ui")?.model).toBeNull();

  await close();
  await open("?view=new-thread");
  await click(/^Model: /);
  await click("GPT-6-Luna");
  await slide(2);
  await type("What should Codex do?", "Add a restart test");
  await click("Start");
  await pass(900);
  expect(text()).toContain("Add a restart test");
  expect(shown()).toBe("Model: GPT-6-Luna, High reasoning");
  expect(useStore.getState().newModel).toBeNull();
  check();
  await close();
  await open("?codex=missing");
  expect(() => control(/^Model: /)).toThrow();
});

it("shows how full the coordinator's conversation is, and says what to do about it", async () => {
  await open("?usage=high");
  await click("Context 83% full");
  expect(text()).toContain("Your project memory stays.");
  check();
  await close();
  await open("?chat=empty");
  expect(() => control(/% full$/)).toThrow();
  await close();
  // A new session starts out empty, whatever the last one had come to.
  await open("?usage=high");
  useStore.setState((s) => ({ chat: { ...s.chat, events: [...s.chat.events, { v: 1, ts: new Date().toISOString(), type: "restarted", payload: {} }] } }));
  await expect.poll(() => document.querySelector('[aria-label$="% full"]')).toBeNull();
});

it("tells the host when the conversation comes on the page and goes, for the number on the icon", async () => {
  await open("");
  const sent: WebviewMessage[] = [];
  setDevHost((msg) => void sent.push(msg));
  await click("Tasks");
  await click("Home");
  expect(sent.filter((m) => m.type === "showsChat").map((m) => m.shows)[0]).toBe(false);
  expect(sent.filter((m) => m.type === "showsChat").at(-1)).toEqual({ type: "showsChat", shows: true });
  check();
});
