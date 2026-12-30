// Downloads the VS Code that `pnpm test:vscode` runs in, and tries again when that fails. CI runs
// this before the tests, which then use the copy in .vscode-test/ even if they cannot get online.
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { downloadAndUnzipVSCode } from "@vscode/test-electron";

// Of several addresses, Node gives each only 250 ms before the next, which is short for a busy network.
setDefaultAutoSelectFamilyAttemptTimeout(3_000);
// A damaged download also throws outside the try below, which would end this without a new one.
process.on("uncaughtException", (err) => console.error(err));

const waits = [10, 30, 60]; // seconds before each new try

for (let tries = 1; ; tries++) {
  try {
    await downloadAndUnzipVSCode({ extensionDevelopmentPath: "." });
    break;
  } catch (err) {
    console.error(err);
    const wait = waits[tries - 1];
    if (wait === undefined) {
      console.error(`::error::Could not download VS Code in ${tries} tries, so the tests that run in it were skipped. Use Re-run failed jobs.`);
      process.exit(1);
    }
    console.error(`::warning::Could not download VS Code. Trying again in ${wait} seconds.`);
    await sleep(wait * 1000);
  }
}
// A try that broke off can leave a process behind that would keep this one open.
process.exit(0);
