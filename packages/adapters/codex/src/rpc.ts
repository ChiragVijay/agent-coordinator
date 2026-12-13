import type { Readable, Writable } from "node:stream";

export type RpcId = number | string;

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly method?: string,
  ) {
    super(message);
  }
}

interface Pending {
  method: string;
  resolve(value: unknown): void;
  reject(err: Error): void;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * JSON-RPC 2.0 over newline-delimited JSON, as Codex's app-server speaks it (it leaves out
 * the `"jsonrpc": "2.0"` field, and so do we). Requests can go both ways: the server asks
 * the client for approvals.
 */
export class JsonRpcConnection {
  private nextId = 1;
  private buffer = "";
  private readonly pending = new Map<RpcId, Pending>();
  private closedWith: Error | null = null;

  /** Called for each notification from the server. */
  onNotification: (method: string, params: unknown) => void = () => {};
  /** Called for each request from the server; answer it with `respond` or `respondError`. */
  onRequest: (id: RpcId, method: string, params: unknown) => void = () => {};
  /** Lines that are not JSON (or not JSON-RPC), so they can be logged. */
  onJunk: (line: string) => void = () => {};

  constructor(
    input: Readable,
    private readonly output: Writable,
  ) {
    input.setEncoding("utf8");
    input.on("data", (chunk: string) => this.feed(chunk));
    // A write after the process exited fails here; the exit handler reports it.
    output.on("error", () => undefined);
  }

  get closed(): boolean {
    return this.closedWith !== null;
  }

  request<T>(method: string, params: unknown, timeoutMs = 0): Promise<T> {
    if (this.closedWith) return Promise.reject(this.closedWith);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new RpcError(-32000, `${method} got no answer in ${Math.round(timeoutMs / 1000)} seconds`, method));
            }, timeoutMs)
          : null;
      this.pending.set(id, { method, resolve: resolve as (v: unknown) => void, reject, timer });
      this.write({ method, id, params });
    });
  }

  notify(method: string, params?: unknown): void {
    this.write(params === undefined ? { method } : { method, params });
  }

  respond(id: RpcId, result: unknown): void {
    this.write({ id, result });
  }

  respondError(id: RpcId, code: number, message: string): void {
    this.write({ id, error: { code, message } });
  }

  /** Fails every request still waiting; later calls fail at once with the same error. */
  close(err: Error): void {
    if (this.closedWith) return;
    this.closedWith = err;
    for (const p of this.pending.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  private write(message: unknown): void {
    if (this.closedWith) return;
    this.output.write(`${JSON.stringify(message)}\n`);
  }

  private feed(chunk: string): void {
    this.buffer += chunk;
    let nl = this.buffer.indexOf("\n");
    while (nl >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (line) this.dispatch(line);
      nl = this.buffer.indexOf("\n");
    }
  }

  private dispatch(line: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      this.onJunk(line);
      return;
    }
    if (typeof msg !== "object" || msg === null) return this.onJunk(line);
    const m = msg as { id?: RpcId; method?: unknown; params?: unknown; result?: unknown; error?: unknown };
    if (typeof m.method === "string") {
      if (m.id !== undefined && m.id !== null) this.onRequest(m.id, m.method, m.params);
      else this.onNotification(m.method, m.params);
      return;
    }
    if (m.id === undefined || m.id === null) return this.onJunk(line);
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id);
    if (p.timer) clearTimeout(p.timer);
    if (m.error !== undefined) {
      const e = (m.error ?? {}) as { code?: unknown; message?: unknown };
      p.reject(
        new RpcError(
          typeof e.code === "number" ? e.code : -32000,
          typeof e.message === "string" ? e.message : "unknown error",
          p.method,
        ),
      );
    } else {
      p.resolve(m.result);
    }
  }
}
