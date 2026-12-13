import { describe, expect, it } from "vitest";
import { commandSpec, findOnPath } from "../src/command";

const files = (list: string[]) => async (f: string) => list.includes(f);

describe("findOnPath", () => {
  it("searches PATH in order on macOS and Linux", async () => {
    const found = await findOnPath("codex", {
      platform: "linux",
      env: { PATH: "/usr/bin:/opt/node/bin:/usr/local/bin" },
      isExecutable: files(["/opt/node/bin/codex", "/usr/local/bin/codex"]),
    });
    expect(found).toBe("/opt/node/bin/codex");
  });

  it("uses PATHEXT on Windows, preferring .exe over npm's .cmd, and reads Path in any case", async () => {
    const host = {
      platform: "win32" as const,
      env: { Path: 'C:\\Tools;"C:\\Program Files\\nodejs"', PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      isExecutable: files(["C:\\Program Files\\nodejs\\codex.cmd", "C:\\Program Files\\nodejs\\codex", "C:\\Tools\\codex.exe"]),
    };
    expect(await findOnPath("codex", host)).toBe("C:\\Tools\\codex.exe");
    const npmOnly = { ...host, isExecutable: files(["C:\\Program Files\\nodejs\\codex.cmd", "C:\\Program Files\\nodejs\\codex"]) };
    expect(await findOnPath("codex", npmOnly)).toBe("C:\\Program Files\\nodejs\\codex.cmd");
  });

  it("finds nothing when PATH is empty", async () => {
    expect(await findOnPath("codex", { platform: "darwin", env: {}, isExecutable: async () => true })).toBeNull();
  });
});

describe("commandSpec", () => {
  it("runs executables directly", () => {
    expect(commandSpec("/usr/local/bin/codex", ["app-server"], { platform: "linux", env: {} })).toEqual({
      file: "/usr/local/bin/codex",
      args: ["app-server"],
      verbatim: false,
    });
    expect(commandSpec("C:\\Tools\\codex.exe", ["app-server"], { platform: "win32", env: {} }).verbatim).toBe(false);
  });

  it("runs a .cmd through cmd.exe with the path quoted", () => {
    const spec = commandSpec("C:\\Program Files\\nodejs\\codex.cmd", ["login", "status"], {
      platform: "win32",
      env: { ComSpec: "C:\\Windows\\system32\\cmd.exe" },
    });
    expect(spec).toEqual({
      file: "C:\\Windows\\system32\\cmd.exe",
      args: ["/d", "/s", "/c", '""C:\\Program Files\\nodejs\\codex.cmd" login status"'],
      verbatim: true,
    });
  });

  it("refuses anything cmd.exe could misread", () => {
    const win = { platform: "win32" as const, env: {} };
    expect(() => commandSpec("C:\\%PATH%\\codex.cmd", ["app-server"], win)).toThrow(/cmd.exe/);
    expect(() => commandSpec("C:\\x\\codex.cmd", ["a&b"], win)).toThrow(/cmd.exe/);
  });
});
