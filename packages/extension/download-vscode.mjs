// Downloads the VS Code that `pnpm test:vscode` runs in, and tries again when that fails. CI runs
// this before the tests, which then use the copy in .vscode-test/ even if they cannot get online.
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { downloadAndUnzipVSCode } from "@vscode/test-electron";

// Node gives up on an address after 250 ms, which is short for a busy network.
setDefaultAutoSelectFamilyAttemptTimeout(5_000);

const extensionDevelopmentPath = fileURLToPath(new URL(".", import.meta.url));
const waits = [10, 30, 60]; // seconds before each new try

for (let tries = 1; ; tries++) {
  try {
    await downloadAndUnzipVSCode({ extensionDevelopmentPath });
    break;
  } catch (err) {
    console.error(err);
    const wait = waits[tries - 1];
    if (wait === undefined) {
      console.error(`::error::Could not download VS Code in ${tries} tries, so its tests did not run. Use Re-run failed jobs.`);
      process.exit(1);
    }
    console.error(`::warning::Could not download VS Code. Trying again in ${wait} seconds.`);
    await sleep(wait * 1000);
  }
}
// A try that broke off can leave a process behind that would keep this one open.
process.exit(0);
