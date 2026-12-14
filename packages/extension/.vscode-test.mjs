// Runs test/*.test.ts inside a real VS Code (see `pnpm test:vscode`), opened on a fresh git
// repository with one commit, with workspace trust off and no other extensions loaded.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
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

// A `codex` launcher for the test fake, run by this Node: a shell script on macOS and Linux and
// a .cmd file on Windows, the same shapes a real install has. The tests point the
// agentCoordinator.codex.path setting at it, so no real Codex or account is needed.
const fake = fileURLToPath(new URL("../adapters/codex/test/fixtures/fake-codex.mjs", import.meta.url));
const bin = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ac-bin-")));
let codex;
if (process.platform === "win32") {
  codex = path.join(bin, "codex.cmd");
  writeFileSync(codex, `@"${process.execPath}" "${fake}" %*\r\n`);
} else {
  codex = path.join(bin, "codex");
  writeFileSync(codex, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
  chmodSync(codex, 0o755);
}

export default defineConfig({
  files: "out/test/**/*.test.js",
  workspaceFolder: repo,
  launchArgs: ["--disable-extensions", "--disable-workspace-trust", `--user-data-dir=${userData}`],
  env: { AC_TEST_CODEX: codex },
  mocha: { ui: "bdd", timeout: 60_000 },
});
