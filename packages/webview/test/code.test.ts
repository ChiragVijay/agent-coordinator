import { getSharedHighlighter } from "@pierre/diffs";
import { describe, expect, it } from "vitest";
import { CODE_THEMES, bundledLanguages, themes } from "../src/components/code";
import { codeLanguage } from "../src/components/Diff";

describe("colours for code", () => {
  it("has a grammar for each language, by the name the diff library asks for", async () => {
    for (const [name, load] of Object.entries(bundledLanguages)) {
      const grammars = (await load()).default;
      expect(grammars.some((g) => g.name === name || g.aliases?.includes(name)), name).toBe(true);
    }
  });

  it("has each theme under its own name", async () => {
    for (const name of Object.keys(CODE_THEMES)) expect((await themes.getTheme(name)?.load())?.default.name).toBe(name);
  });

  it("is what the diff library draws with, in place of its own full lists", async () => {
    await expect(getSharedHighlighter({ themes: ["dark-plus"], langs: ["typescript"] })).resolves.toBeTruthy();
    await expect(getSharedHighlighter({ themes: ["dark-plus"], langs: ["emacs-lisp"] })).rejects.toThrow(/emacs-lisp/);
    await expect(getSharedHighlighter({ themes: ["monokai"], langs: [] })).rejects.toThrow(/monokai/);
  });

  it("colours what people commonly have in a repository, and shows the rest as plain text", () => {
    const of = (...files: string[]) => files.map(codeLanguage);
    expect(of("src/a.ts", "b.tsx", "c.py", "Dockerfile", "deploy.yml", "main.go", "x.h")).toEqual(["typescript", "tsx", "python", "dockerfile", "yml", "go", "objective-cpp"]);
    expect(of("app.component.ts", "app.component.html", "a.json5", "b.jsonl")).toEqual(["typescript", "html", "jsonc", "json"]);
    expect(of("a.pl", "View.m", "a.xsl")).toEqual(["perl", "objective-cpp", "xml"]);
    expect(of("init.el", "a.adoc", "LICENSE", "constructor", "a.toString")).toEqual(["text", "text", "text", "text", "text"]);
  });
});
