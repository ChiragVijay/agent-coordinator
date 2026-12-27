import { afterEach, describe, expect, it, vi } from "vitest";
import { detectCodex, INSTALL_COMMAND, LOGIN_COMMAND } from "../src/detect";
import { CodexAdapter } from "../src/index";
import { fakeCodex } from "./helpers";

afterEach(() => vi.unstubAllEnvs());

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
      models: {
        models: [
          { id: "fake-large", name: "Fake-Large", description: "Fake-Large, for the tests", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
          { id: "fake-small", name: "Fake-Small", description: "Fake-Small, for the tests", efforts: ["low", "medium"], defaultEffort: "medium" },
        ],
        default: { model: "fake-large", effort: null },
      },
    });
  });

  it("says how to sign in when Codex is signed out", async () => {
    vi.stubEnv("FAKE_CODEX_LOGGED_OUT", "1");
    const status = await detectCodex({ override: fakeCodex() });
    expect(status.state).toBe("signed-out");
    expect(status.fix).toBe(LOGIN_COMMAND);
  });

  it("is ready without a sign-in when Codex uses a provider that needs none", async () => {
    vi.stubEnv("FAKE_CODEX_PROVIDER", "own");
    const status = await detectCodex({ override: fakeCodex() });
    expect(status).toMatchObject({ state: "ready", account: null, fix: null });
  });

  it("passes on what Codex says when its own settings are broken", async () => {
    vi.stubEnv("FAKE_CODEX_BAD_CONFIG", "1");
    const status = await detectCodex({ override: fakeCodex() });
    expect(status).toMatchObject({ state: "error", fix: null });
    expect(status.message).toContain("Error loading configuration: config.toml:1:7");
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
    // A task that cannot start says the same.
    const adapter = new CodexAdapter({ override: () => "/no/such/codex", clientVersion: "0" });
    await expect(adapter.start({} as Parameters<typeof adapter.start>[0])).rejects.toThrow(status.message!);
  });
});
