import { describe, expect, it } from "vitest";
import { bundledLanguages, themes } from "../src/components/code";
import { codeLanguage } from "../src/components/Diff";

describe("colours for code", () => {
  it("has a grammar for each language, by the name the diff library asks for", async () => {
    for (const [name, load] of Object.entries(bundledLanguages)) {
      const grammars = (await load()).default;
      expect(grammars.some((g) => g.name === name || g.aliases?.includes(name)), name).toBe(true);
    }
  });

  it("has each theme under its own name", async () => {
    for (const name of ["light-plus", "dark-plus", "github-light-high-contrast", "github-dark-high-contrast", "tokyo-night"]) {
      expect((await themes.getTheme(name)?.load())?.default.name).toBe(name);
    }
    expect(themes.getTheme("monokai")).toBeUndefined();
  });

  it("colours what people commonly have in a repository, and shows the rest as plain text", () => {
    const of = (...files: string[]) => files.map(codeLanguage);
    expect(of("src/a.ts", "b.tsx", "c.py", "Dockerfile", "deploy.yml", "main.go", "x.h")).toEqual(["typescript", "tsx", "python", "dockerfile", "yml", "go", "objective-cpp"]);
    expect(of("app.component.ts", "app.component.html", "a.json5", "b.jsonl")).toEqual(["typescript", "html", "jsonc", "json"]);
    expect(of("init.el", "a.nb", "LICENSE", "constructor", "a.toString")).toEqual(["text", "text", "text", "text", "text"]);
  });
});
