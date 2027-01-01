import { execSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
const run = () => spawnSync("pnpm exec vitest run test/chatService.test.ts", { shell: true, encoding: "utf8" });
let bad = 0;
for (let i = 1; i <= 25; i++) {
  const r = run();
  if (r.status !== 0) { bad++; console.log(r.stdout, r.stderr); }
}
console.log(`REPEAT with the fix: ${25 - bad}/25 passed`);
const file = "src/node/chatService.ts";
const fixed = readFileSync(file, "utf8");
const old = fixed.replace(/( +\/\/ Stop's time can run out[^\n]*\r?\n[^\n]*\n[^\n]*\n[^\n]*\n)/, "");
if (old === fixed) throw new Error("nothing taken out");
writeFileSync(file, old);
const r = run();
writeFileSync(file, fixed);
console.log(r.stdout.split("\n").filter((l) => /Tests |FAIL/.test(l)).map((l) => `CONTROL without the fix: ${l}`).join("\n"));
if (bad || r.status === 0) process.exit(1);
