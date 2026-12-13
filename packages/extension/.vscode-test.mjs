// Runs test/*.test.ts inside a real VS Code (see `pnpm test:vscode`), opened on a fresh git
// repository with one commit, with workspace trust off and no other extensions loaded.
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { defineConfig } from "@vscode/test-cli";

const repo = path.join(realpathSync.native(mkdtempSync(path.join(tmpdir(), "ac-vscode-"))), "sample-app");
const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
execFileSync("git", ["init", "-q", "-b", "main", repo], { stdio: "ignore" });
git("config", "user.email", "test@example.invalid");
git("config", "user.name", "Test");
git("config", "commit.gpgsign", "false");
writeFileSync(path.join(repo, "README.md"), "# sample\n");
git("add", ".");
git("commit", "-q", "-m", "init");

// A short profile folder: macOS limits socket paths to about 100 characters, and VS Code
// puts one in this folder, which the default (inside .vscode-test/) can exceed in CI.
const userData = mkdtempSync(path.join(tmpdir(), "ac-ud-"));

export default defineConfig({
  files: "out/test/**/*.test.js",
  workspaceFolder: repo,
  launchArgs: ["--disable-extensions", "--disable-workspace-trust", `--user-data-dir=${userData}`],
  mocha: { ui: "bdd", timeout: 60_000 },
});
