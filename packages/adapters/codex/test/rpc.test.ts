import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { JsonRpcConnection, RpcError } from "../src/rpc";

function pair() {
  const fromServer = new PassThrough();
  const toServer = new PassThrough();
  const sent: unknown[] = [];
  toServer.setEncoding("utf8");
  toServer.on("data", (chunk: string) => {
    for (const line of chunk.split("\n").filter(Boolean)) sent.push(JSON.parse(line));
  });
  const conn = new JsonRpcConnection(fromServer, toServer);
  const tick = () => new Promise((r) => setImmediate(r));
  return { conn, sent, server: (msg: unknown) => fromServer.write(`${JSON.stringify(msg)}\n`), raw: (s: string) => fromServer.write(s), tick };
}

describe("JsonRpcConnection", () => {
  it("matches answers to requests, without the jsonrpc field", async () => {
    const { conn, sent, server, tick } = pair();
    const answer = conn.request<{ ok: boolean }>("thread/start", { cwd: "/w" });
    await tick();
    expect(sent).toEqual([{ method: "thread/start", id: 1, params: { cwd: "/w" } }]);
    server({ id: 1, result: { ok: true } });
    await expect(answer).resolves.toEqual({ ok: true });
  });

  it("turns error answers into RpcError", async () => {
    const { conn, server } = pair();
    const answer = conn.request("turn/start", {});
    server({ id: 1, error: { code: -32001, message: "Server overloaded; retry later." } });
    await expect(answer).rejects.toMatchObject({ code: -32001, message: "Server overloaded; retry later." });
    await expect(answer).rejects.toBeInstanceOf(RpcError);
  });

  it("splits lines that arrive in pieces and skips noise", async () => {
    const { conn, raw, tick } = pair();
    const seen: string[] = [];
    const junk: string[] = [];
    conn.onNotification = (method) => seen.push(method);
    conn.onJunk = (line) => junk.push(line);
    raw('{"method":"turn/sta');
    raw('rted","params":{}}\nnot json\n{"method":"turn/completed"}\n');
    await tick();
    expect(seen).toEqual(["turn/started", "turn/completed"]);
    expect(junk).toEqual(["not json"]);
  });

  it("passes server requests on and sends the reply", async () => {
    const { conn, sent, server, tick } = pair();
    conn.onRequest = (id, method) => {
      expect(method).toBe("item/commandExecution/requestApproval");
      conn.respond(id, { decision: "accept" });
    };
    server({ method: "item/commandExecution/requestApproval", id: 7, params: {} });
    await tick();
    expect(sent).toEqual([{ id: 7, result: { decision: "accept" } }]);
  });

  it("fails waiting requests when closed", async () => {
    const { conn } = pair();
    const answer = conn.request("initialize", {});
    conn.close(new Error("Codex exited."));
    await expect(answer).rejects.toThrow("Codex exited.");
    await expect(conn.request("x", {})).rejects.toThrow("Codex exited.");
  });
});
