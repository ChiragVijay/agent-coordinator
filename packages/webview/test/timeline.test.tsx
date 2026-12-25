import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { ThreadEvent } from "@agent-coordinator/core";
import { unwrapped } from "../src/components/command";
import { Markdown } from "../src/components/Markdown";
import { lasted } from "../src/components/time";
import { read } from "../src/views/Timeline";

const ev = (type: string, payload: object, n = 0) => ({ v: 1, ts: new Date(n).toISOString(), threadId: "t", type, payload }) as ThreadEvent;
const ran = (title: string) => ev("tool-call", { itemId: title, tool: "command", title, status: "completed", exitCode: 0, output: null, durationMs: 1 });
const said = (text: string) => ev("agent-message", { itemId: text, text });
const failed = (error: string) => ev("turn-complete", { turnId: "t", status: "failed", error });

const at = (e: ThreadEvent, seconds: number) => ({ ...e, ts: new Date(seconds * 1000).toISOString() });
const asked = (text: string) => ev("user-message", { text, by: "user" });
const done = ev("turn-complete", { turnId: "t", status: "completed", error: null });
/** Rows in short: folded work as how many steps it has and how many seconds it took. */
const shape = (log: ThreadEvent[]) => read(log).rows.map((r) => ("work" in r ? [r.work.items.length, r.work.ms / 1000] : r.event.type === "agent-message" ? r.event.payload.text : r.event.type));

it("folds a turn's work into one row, with what was said in passing, and leaves the answer in sight", () => {
  const log = [at(asked("Go"), 0), at(said("I'll look first."), 2), at(ran("a"), 5), at(said("Found it."), 6), at(ran("b"), 9), at(said("All done."), 12), at(done, 13)];
  expect(shape(log)).toEqual(["user-message", [4, 12], "All done."]);
  // The next turn is work of its own.
  expect(shape([...log, at(asked("More"), 100), at(ran("c"), 103), at(done, 105)])).toEqual(["user-message", [4, 12], "All done.", "user-message", [1, 5]]);
});

it("never folds away an answer", () => {
  const long = "A finding. ".repeat(60);
  expect(shape([asked("Go"), ran("a"), said(long), ran("b"), said("Done."), done])).toEqual(["user-message", [1, 0], long, [1, 0], "Done."]);
  // The last thing said is the answer, also when a step comes after it.
  expect(shape([asked("Go"), said("It is in a.ts."), ran("rm tmp"), done])).toEqual(["user-message", "It is in a.ts.", [1, 0]]);
});

it("does not count the time a task waited for the user", () => {
  const asks = ev("approval-request", { requestId: "r", kind: "command", title: "pnpm test", cwd: null, reason: null });
  const allowed = ev("approval-decision", { requestId: "r", decision: "allow" });
  const log = [at(asked("Go"), 0), at(ran("a"), 5), at(asks, 10), at(allowed, 610), at(ran("pnpm test"), 620)];
  expect(shape(log.slice(0, 3))).toEqual(["user-message", [1, 10], "approval-request"]);
  expect(shape([...log, at(said("Passed."), 625)])).toEqual(["user-message", [3, 25], "Passed."]);
  expect(read(log).turn).toMatchObject({ waited: 600_000, over: false });
});

it("gives rows keys that never change as the log grows", () => {
  const log = [asked("Go"), ran("a"), said("x")];
  const keys = (l: ThreadEvent[]) => read(l).rows.map((r) => r.at);
  expect(keys([...log, ran("b"), said("y"), done])).toEqual([0, 1, 4]);
  expect(keys(log)).toEqual([0, 1, 2]);
});

it("says how long something took in as few words as it can", () => {
  expect([0, 48_400, 60_000, 134_000, 3_600_000, 3_780_000].map(lasted)).toEqual(["1s", "48s", "1m", "2m 14s", "1h", "1h 3m"]);
});

it("offers a restart only while nothing has happened since the error", () => {
  const error = ev("error", { message: "Gone", detail: null });
  expect(read([error]).stoppedAt).toBe(0);
  expect(read([error, ev("user-message", { text: "Again" })]).stoppedAt).toBe(-1);
});

it("says once why a turn failed", () => {
  const error = ev("error", { message: "Gone", detail: null });
  expect(read([error, failed("Gone")]).rows).toHaveLength(1);
  expect(read([error, failed("Something else")]).rows).toHaveLength(2);
});

it("reads a very long log quickly", () => {
  const log = Array.from({ length: 50_000 }, (_, i) => (i % 2 ? ran(`c${i}`) : said(`m${i}`)));
  const start = performance.now();
  expect(read(log).rows.length).toBeGreaterThan(0);
  // One pass takes a few milliseconds. Looking each row up in the log took many seconds.
  expect(performance.now() - start).toBeLessThan(1000);
});

it.each([
  ["Wants to run /bin/bash -lc 'pnpm test --run'", "Wants to run pnpm test --run"],
  ["bash -lc ls", "ls"],
  ['/usr/bin/zsh -c "git status"', "git status"],
  // Cut short on the way here, so the closing quote is gone.
  ["Running /bin/bash -lc 'cat a.txt…", "Running cat a.txt…"],
  // What is inside is not certain, so all of it stays.
  [`bash -lc 'echo '"'"'hi'"'"''`, `bash -lc 'echo '"'"'hi'"'"''`],
  ['bash -lc "echo $HOME"', 'bash -lc "echo $HOME"'],
  ["pnpm test", "pnpm test"],
])("shows the command inside a shell's wrapper: %s", (raw, shown) => {
  expect(unwrapped(raw)).toBe(shown);
});

const html = (text: string) => renderToStaticMarkup(<Markdown text={text} />);

it("renders an agent's text as text, whatever is in it", () => {
  expect(html("<img src=x onerror=alert(1)>")).toContain("&lt;img");
  expect(html("[x](javascript:alert(1)) [y](command:foo) [z](https://example.com)")).toBe(
    '<div class="md"><p><code>x</code>) <code>y</code> <a href="https://example.com" title="https://example.com">z</a></p></div>',
  );
});

it("renders lists, headings, code and bold that is still arriving", () => {
  expect(html("## Plan\n1. **One**\n\n2. Two\n   more\n\n```\n**raw**\n```\nend **bo")).toBe(
    '<div class="md"><strong>Plan</strong><ol start="1"><li><strong>One</strong></li><li>Two\nmore</li></ol><pre class="well">**raw**</pre><p>end <strong>bo</strong></p></div>',
  );
});
