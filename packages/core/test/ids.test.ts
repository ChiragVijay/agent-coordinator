import { describe, expect, it } from "vitest";
import { commitMessage, MAX_COMMIT_MESSAGE } from "../src/index";

describe("commitMessage", () => {
  it("says what was asked for under the name, and nothing twice", () => {
    expect(commitMessage("Fix login", "")).toBe("Fix login");
    expect(commitMessage("Fix login", " Fix login.\r\n")).toBe("Fix login");
    expect(commitMessage("Fix login", "Fix login:\r\n- on Safari\r\n- on Edge")).toBe("Fix login\n\n- on Safari\n- on Edge");
    expect(commitMessage("Login", "Fix login on Safari")).toBe("Login\n\nFix login on Safari");
  });

  it("stays within what a merge takes", () => {
    const long = commitMessage("Long", "word ".repeat(10_000));
    expect(long.length).toBeLessThanOrEqual(MAX_COMMIT_MESSAGE);
    // Not cut through the middle of an emoji.
    for (const name of ["Long", "Long1"]) expect(() => encodeURIComponent(commitMessage(name, "😀".repeat(6_000)))).not.toThrow();
    expect(long).toMatch(/^Long\n\nword .*…$/s);
  });
});
