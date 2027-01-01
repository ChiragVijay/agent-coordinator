import { execSync } from "node:child_process";
for (let i = 1; i <= 25; i++) {
  execSync('npx vitest run lease agentRunner -t "TurnLeases|sent once|folder"', { stdio: "inherit" });
  console.log(`REPEAT ${i} of 25 passed`);
}
