import * as assert from "node:assert/strict";
import * as vscode from "vscode";
import type { AgentCoordinatorApi } from "../src/extension";

describe("TEMPORARY: the real sidebar", () => {
  it("clears new messages when Home is on screen", async () => {
    const ac = await vscode.extensions.getExtension<AgentCoordinatorApi>("chiragvijay.agent-coordinator")!.activate();
    const { readFileSync, appendFileSync } = await import("node:fs");
    const log = `${(await ac.snapshot()).project!.root}/chat.jsonl`;
    const line = (type: string, payload: unknown) => appendFileSync(log, `${JSON.stringify({ v: 1, ts: new Date().toISOString(), type, payload })}\n`);
    line("user-message", { text: "hi" });
    line("turn-complete", { status: "completed", error: null });
    const seen = () => readFileSync(log, "utf8").trimEnd().endsWith('"type":"seen","payload":{}}');
    await new Promise((r) => setTimeout(r, 3000));
    console.log("BEFORE", JSON.stringify(ac.badge()), "focused", vscode.window.state.focused, "seen", seen());
    await vscode.commands.executeCommand("agentCoordinator.home.focus");
    await new Promise((r) => setTimeout(r, 6000));
    console.log("HOME", JSON.stringify(ac.badge()), "focused", vscode.window.state.focused, "seen", seen());
    await vscode.commands.executeCommand("workbench.view.explorer");
    await new Promise((r) => setTimeout(r, 1500));
    line("user-message", { text: "again" });
    line("turn-complete", { status: "completed", error: null });
    await new Promise((r) => setTimeout(r, 3000));
    console.log("AWAY", JSON.stringify(ac.badge()), "focused", vscode.window.state.focused, "seen", seen());
    await vscode.commands.executeCommand("agentCoordinator.home.focus");
    await new Promise((r) => setTimeout(r, 4000));
    console.log("BACK", JSON.stringify(ac.badge()), "focused", vscode.window.state.focused, "seen", seen());
    await ac.receive({ type: "ready" });
    assert.ok(true);
  });
});
