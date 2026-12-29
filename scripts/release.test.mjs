import assert from "node:assert/strict";
import { test } from "node:test";
import { releaseNotes, releaseVersion } from "./release.mjs";

const published = (...versions) => (v) => versions.includes(v);

test("raises the part that was picked, and starts the ones after it again", () => {
  assert.equal(releaseVersion("0.2.9", "patch", published("0.2.9")), "0.2.10");
  assert.equal(releaseVersion("0.2.9", "minor", published("0.2.9")), "0.3.0");
  assert.equal(releaseVersion("0.2.9", "major", published("0.2.9")), "1.0.0");
});

test("publishes the version in package.json as it is, once", () => {
  assert.equal(releaseVersion("0.2.0", "current", published()), "0.2.0");
  assert.throws(() => releaseVersion("0.2.0", "current", published("0.2.0")), /0\.2\.0 is published already/);
});

test("does not skip a version that nobody got", () => {
  for (const choice of ["patch", "minor", "major"]) assert.throws(() => releaseVersion("0.2.0", choice, published()), /not published yet/);
});

test("does not publish a version twice when main never heard of it", () => {
  for (const choice of ["patch", "minor", "major"]) assert.throws(() => releaseVersion("0.2.0", choice, published("0.2.0", "0.2.1")), /0\.2\.1 is published already/);
});

test("does not go on while the store has a version that was never recorded", () => {
  const released = (store, ...tags) => releaseVersion("0.2.0", "minor", published(...tags), store);
  assert.throws(() => released(["0.2.1", "0.2.0", "0.0.2"], "0.2.0"), /0\.2\.1 is published, but that release is not finished/);
  assert.throws(() => released(["0.10.0", "0.2.0"], "0.2.0"), /0\.10\.0/);
  assert.throws(() => releaseVersion("0.2.0", "current", published(), ["0.2.0", "0.0.2"]), /0\.2\.0 is published, but/);
  assert.equal(released(["0.2.0", "0.0.2"], "0.2.0"), "0.3.0");
  assert.equal(releaseVersion("0.2.0", "current", published(), ["0.0.2"]), "0.2.0");
});

test("refuses anything else", () => {
  assert.throws(() => releaseVersion("0.2.0", undefined, published("0.2.0")), /Pick patch/);
  assert.throws(() => releaseVersion("0.2.0-beta", "minor", published("0.2.0-beta")), /not a version/);
});

test("puts what was unreleased under the version, also with Windows line ends", () => {
  assert.equal(releaseNotes("# Changelog\n\n## Unreleased\n\n- New.\n", "0.2.0"), "# Changelog\n\n## 0.2.0\n\n- New.\n");
  assert.equal(releaseNotes("## Unreleased\r\n\r\n- New.\r\n", "0.2.0"), "## 0.2.0\r\n\r\n- New.\r\n");
  assert.equal(releaseNotes("## 0.2.0\n\n- New.\n", "0.3.0"), "## 0.2.0\n\n- New.\n");
});
