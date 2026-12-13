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

export default defineConfig({
  files: "out/test/**/*.test.js",
  workspaceFolder: repo,
  launchArgs: ["--disable-extensions", "--disable-workspace-trust"],
  mocha: { ui: "bdd", timeout: 60_000 },
});
