import { mkdirSync, symlinkSync } from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hostPlatform } from "../src/command";
import { detectCodex, INSTALL_COMMAND, LOGIN_COMMAND, MIN_VERSION, updateCommand } from "../src/detect";
import { CodexAdapter } from "../src/index";
import { fakeCodex, recorder, tempDir } from "./helpers";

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

  it.each(["0.150.0", "0.150.9-alpha.2", "0.99.0"])("says that %s is too old, and how to update it", async (version) => {
    vi.stubEnv("FAKE_CODEX_VERSION", version);
    // As npm installs it: a link to its package on macOS and Linux, a .cmd file on Windows.
    const dir = tempDir();
    mkdirSync(path.join(dir, "node_modules"));
    let bin = fakeCodex(process.platform === "win32" ? dir : path.join(dir, "node_modules"));
    if (process.platform !== "win32") symlinkSync(bin, (bin = path.join(dir, "codex")));
    const status = await detectCodex({ override: null, host: { ...hostPlatform, env: { ...process.env, PATH: dir, Path: dir } } });
    expect(status).toMatchObject({ state: "outdated", path: bin, version, fix: `${INSTALL_COMMAND}@latest`, models: null });
    expect(status.message).toBe(`Codex ${version} is too old. Agent Coordinator needs ${MIN_VERSION} or newer.`);
    // The setting names one that a command for the Codex on PATH may not reach.
    const set = await detectCodex({ override: bin });
    expect(set).toMatchObject({ state: "outdated", fix: null });
    expect(set.message).toContain(`Update the one at ${bin}, or fix the path in the agentCoordinator.codex.path setting.`);
  });

  it.runIf(process.platform !== "win32")("leaves the way to update to the user when nothing shows it", async () => {
    vi.stubEnv("FAKE_CODEX_VERSION", "0.150.0");
    const dir = path.dirname(fakeCodex());
    const status = await detectCodex({ override: null, host: { ...hostPlatform, env: { PATH: dir } } });
    expect(status).toMatchObject({ state: "outdated", fix: null, message: expect.stringMatching(/Update it the way you installed it\.$/) });
  });

  it("does not let an old one go on with a conversation, which it would forget", async () => {
    vi.stubEnv("FAKE_CODEX_VERSION", "0.150.0");
    const bin = fakeCodex();
    const adapter = new CodexAdapter({ override: () => bin, clientVersion: "0" });
    const options = { cwd: tempDir(), instructions: null, listener: recorder().listener };
    await expect(adapter.start({ ...options, resumeSessionId: "thr_1" })).rejects.toThrow("Codex 0.150.0 is too old.");
    vi.stubEnv("FAKE_CODEX_VERSION", MIN_VERSION);
    const session = await adapter.start({ ...options, resumeSessionId: "thr_1" });
    expect(session.resumed).toBe(true);
    await session.dispose();
  });

  it.each([MIN_VERSION, `${MIN_VERSION}-alpha.3`, "0.180.0", "0.1000.0", "1.0.0", "0.0.0", "0.0.0-dev", "unknown"])("works with %s", async (version) => {
    vi.stubEnv("FAKE_CODEX_VERSION", version);
    expect(await detectCodex({ override: fakeCodex() })).toMatchObject({ state: "ready", message: null });
  });
});

describe("updateCommand", () => {
  const npm = "npm install -g @openai/codex@latest";
  const pnpm = "pnpm add -g @openai/codex@latest";
  const bun = "bun install -g @openai/codex@latest";
  it.each([
    ["C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd", npm],
    ["C:\\Program Files\\nodejs\\codex.CMD", npm],
    ["/usr/local/lib/node_modules/@openai/codex/bin/codex.js", npm],
    ["/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js", npm],
    ["C:\\Users\\me\\AppData\\Local\\pnpm\\codex.CMD", pnpm],
    ["/home/me/.local/share/pnpm/codex", pnpm],
    ["C:\\Users\\me\\.bun\\bin\\codex.exe", bun],
    ["/home/me/.bun/install/global/node_modules/@openai/codex/bin/codex.js", bun],
    ["/opt/homebrew/Caskroom/codex/0.150.0/codex-aarch64-apple-darwin", "brew upgrade --cask codex"],
    ["C:\\Users\\me\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe", "codex update"],
    ["C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Links\\codex.exe", "winget upgrade OpenAI.Codex"],
    ["C:\\Users\\me\\scoop\\shims\\codex.exe", "scoop update codex"],
    ["C:\\Users\\me\\AppData\\Local\\Yarn\\bin\\codex.cmd", "yarn global add @openai/codex@latest"],
    ["/home/me/.config/yarn/global/node_modules/@openai/codex/bin/codex.js", "yarn global add @openai/codex@latest"],
    ["/home/me/.codex/packages/standalone/releases/0.150.0/bin/codex", "codex update"],
  ])("%s", (file, command) => {
    expect(updateCommand(file, "0.150.0")).toBe(command);
  });

  it("names none when nothing shows what installed it, or that one has no update command yet", () => {
    expect(updateCommand("/usr/local/bin/codex", "0.150.0")).toBeNull();
    expect(updateCommand("/home/me/.codex/packages/standalone/releases/0.125.0/bin/codex", "0.125.0")).toBeNull();
  });
});
