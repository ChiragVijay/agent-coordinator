// Gets package.json and the changelog ready for a release, and prints its version. Used by publish.yml:
//   node scripts/release.mjs patch|minor|major|current [the versions in the store]
// A finished release has a tag (v1.2.3), which the workflow pushes after the store took it.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const isOlder = (a, b) => a.localeCompare(b, "en", { numeric: true }) < 0;

/** The version to publish. Refuses a choice that would skip a version nobody got, or publish one twice. */
export function releaseVersion(current, choice, isPublished, store = []) {
  // Only the run that published it knows from which commit.
  const unfinished = store.find((v) => !isPublished(v) && !isOlder(v, current));
  if (unfinished) throw new Error(`${unfinished} is published, but that release is not finished. On the run that published it, use Re-run failed jobs, or finish it by hand as docs/development.md says.`);
  if (choice === "current") {
    if (isPublished(current)) throw new Error(`${current} is published already. Pick patch, minor or major.`);
    return current;
  }
  const part = ["major", "minor", "patch"].indexOf(choice);
  if (part < 0) throw new Error(`Pick patch, minor, major or current, not "${choice}".`);
  if (!/^\d+\.\d+\.\d+$/.test(current)) throw new Error(`"${current}" in package.json is not a version like 1.2.3.`);
  if (!isPublished(current)) throw new Error(`${current} is not published yet. Pick "current" to publish it.`);
  const raise = (part) =>
    current
      .split(".")
      .map((n, i) => (i < part ? n : i === part ? Number(n) + 1 : 0))
      .join(".");
  // Whatever was picked: a later version that main does not know of has to get there first.
  const ahead = [0, 1, 2].map(raise).find(isPublished);
  if (ahead) throw new Error(`${ahead} is published already, but package.json still says ${current}. Use Re-run failed jobs on the run that published it, or finish it by hand as docs/development.md says.`);
  return raise(part);
}

/** The changelog with what was unreleased under the version. */
export const releaseNotes = (changelog, version) => changelog.replace(/^## Unreleased(?=\r?$)/m, `## ${version}`);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = (name) => fileURLToPath(new URL(`../packages/extension/${name}`, import.meta.url));
  const manifest = readFileSync(file("package.json"), "utf8");
  const { version: current } = JSON.parse(manifest);
  const tags = execFileSync("git", ["tag", "--list"], { encoding: "utf8" }).split(/\r?\n/);
  try {
    const version = releaseVersion(current, process.argv[2], (v) => tags.includes(`v${v}`), process.argv.slice(3));
    writeFileSync(file("package.json"), manifest.replace(`"version": "${current}"`, `"version": "${version}"`));
    const changelog = readFileSync(file("CHANGELOG.md"), "utf8");
    const notes = releaseNotes(changelog, version);
    if (notes === changelog) console.error(`::warning::The changelog has no "## Unreleased" part, so it says nothing about ${version}.`);
    writeFileSync(file("CHANGELOG.md"), notes);
    console.log(version);
  } catch (err) {
    // GitHub shows a line like this at the top of the run.
    console.error(`::error::${err.message}`);
    process.exitCode = 1;
  }
}
