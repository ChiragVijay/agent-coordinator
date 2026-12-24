import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { ThreadEvent } from "@agent-coordinator/core";
import { unwrapped } from "../src/components/command";
import { Markdown } from "../src/components/Markdown";
import { read } from "../src/views/Timeline";

const ev = (type: string, payload: object, n = 0) => ({ v: 1, ts: new Date(n).toISOString(), threadId: "t", type, payload }) as ThreadEvent;
const ran = (title: string) => ev("tool-call", { itemId: title, tool: "command", title, status: "completed", exitCode: 0, output: null, durationMs: 1 });
const said = (text: string) => ev("agent-message", { itemId: text, text });
const failed = (error: string) => ev("turn-complete", { turnId: "t", status: "failed", error });

it("folds steps together and gives rows keys that never change as the log grows", () => {
  const log = [ran("a"), ran("b"), said("x"), ran("c")];
  const rows = read(log).rows;
  expect(rows.map((r) => ("steps" in r ? r.steps.length : r.event.type))).toEqual([2, "agent-message", 1]);
  expect(read([...log, ran("d"), said("y")]).rows.map((r) => r.at)).toEqual([...rows.map((r) => r.at), 5]);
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
  expect(read(log).rows).toHaveLength(50_000);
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
