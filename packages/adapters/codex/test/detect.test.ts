import { afterEach, describe, expect, it } from "vitest";
import { detectCodex, INSTALL_COMMAND, LOGIN_COMMAND } from "../src/detect";
import { fakeCodex } from "./helpers";

afterEach(() => {
  delete process.env.FAKE_CODEX_LOGGED_OUT;
});

describe("detectCodex", () => {
  it("reads the version and the sign-in", async () => {
    const bin = fakeCodex();
    const status = await detectCodex({ override: bin });
    expect(status).toEqual({
      agent: "codex",
      state: "ready",
      path: bin,
      version: "9.9.9-fake",
      account: "ChatGPT",
      fix: null,
      message: null,
    });
  });

  it("says how to sign in when Codex is signed out", async () => {
    process.env.FAKE_CODEX_LOGGED_OUT = "1";
    const status = await detectCodex({ override: fakeCodex() });
    expect(status.state).toBe("signed-out");
    expect(status.fix).toBe(LOGIN_COMMAND);
  });

  it("says how to install Codex when it is not on PATH", async () => {
    const status = await detectCodex({
      override: null,
      host: { platform: "linux", env: { PATH: "/nowhere" }, isExecutable: async () => false },
    });
    expect(status.state).toBe("not-found");
    expect(status.fix).toBe(INSTALL_COMMAND);
  });

  it("points at the setting when the path override is wrong", async () => {
    const status = await detectCodex({ override: "/no/such/codex" });
    expect(status.state).toBe("not-found");
    expect(status.fix).toBeNull();
    expect(status.message).toContain("agentCoordinator.codex.path");
  });
});
