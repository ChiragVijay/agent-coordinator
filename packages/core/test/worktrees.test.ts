import { realpathSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { Git } from "../src/node/git";
import { defaultWorktreeRoot, displayPath, worktreeRoot } from "../src/node/worktrees";
import { git, tempDir, tempRepo } from "./helpers";

const home = path.resolve("/home/dev");
const repo = path.join(home, "code", "my-app");

describe("worktreeRoot", () => {
  it("defaults to a folder next to the repository, named after it", () => {
    expect(worktreeRoot(repo)).toBe(path.join(home, "code", "my-app.worktrees"));
    expect(worktreeRoot(repo, "  ")).toBe(path.join(home, "code", "my-app.worktrees"));
  });

  it("stays inside the repository when it sits at a drive root", () => {
    const root = path.parse(repo).root;
    expect(defaultWorktreeRoot(root)).toBe(path.join(root, ".worktrees"));
  });

  it("resolves a relative setting from the repository, and ~ from home", () => {
    expect(worktreeRoot(repo, ".worktrees")).toBe(path.join(repo, ".worktrees"));
    expect(worktreeRoot(repo, "../trees")).toBe(path.join(home, "code", "trees"));
    expect(worktreeRoot(repo, "~/worktrees", home)).toBe(path.join(home, "worktrees"));
    expect(worktreeRoot(repo, path.join(home, "abs"))).toBe(path.join(home, "abs"));
  });
});

describe("displayPath", () => {
  it("shows nearby folders relative to the repository", () => {
    expect(displayPath(worktreeRoot(repo), { repoRoot: repo, home })).toBe(path.join("..", "my-app.worktrees"));
    expect(displayPath(path.join(repo, ".worktrees"), { repoRoot: repo, home })).toBe(".worktrees");
  });

  it("shortens other folders in the home folder with ~", () => {
    expect(displayPath(path.join(home, "worktrees"), { repoRoot: repo, home })).toBe(`~${path.sep}worktrees`);
  });

  it("shows anything else in full", () => {
    const elsewhere = path.resolve("/srv/trees");
    expect(displayPath(elsewhere, { repoRoot: repo, home })).toBe(elsewhere);
  });
});

describe("Git.mainRoot", () => {
  it("is the repository itself in the main checkout", async () => {
    const r = tempRepo();
    expect(await new Git().mainRoot(r)).toBe(r);
  });

  it("is the main checkout from inside a linked worktree, so worktrees never nest", async () => {
    const r = tempRepo();
    const linked = path.join(tempDir(), "linked");
    git(r, "worktree", "add", "-q", "-b", "side", linked);
    // Compared as real paths: temp folders can be links (macOS) or short names (Windows).
    const main = await new Git().mainRoot(linked);
    expect(realpathSync.native(main)).toBe(realpathSync.native(r));
  });
});
