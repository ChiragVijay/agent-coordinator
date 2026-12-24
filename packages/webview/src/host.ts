import { HostMessage, type WebviewMessage } from "@agent-coordinator/core";

interface VsCodeApi {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
}

declare global {
  interface Window {
    acquireVsCodeApi?: () => VsCodeApi;
  }
}

const api: VsCodeApi | null = typeof window.acquireVsCodeApi === "function" ? window.acquireVsCodeApi() : null;

type Listener = (msg: HostMessage) => void;
let listener: Listener = () => undefined;
/** In the browser dev preview, a fake host answers instead of the extension. */
let devHost: ((msg: WebviewMessage) => void) | null = null;

export function send(msg: WebviewMessage): void {
  if (api) api.postMessage(msg);
  else devHost?.(msg);
}

export function onHostMessage(fn: Listener): void {
  listener = fn;
}

/** Delivers a message from the host after validating it against the shared protocol. */
export function receive(raw: unknown): void {
  const parsed = HostMessage.safeParse(raw);
  if (parsed.success) listener(parsed.data);
  else console.warn("Agent Coordinator: ignored a malformed host message", parsed.error);
}

export function setDevHost(fn: (msg: WebviewMessage) => void): void {
  devHost = fn;
}

export const isVsCode = api !== null;

/** What this view saved before VS Code last threw its page away; unchecked, see `readSaved`. */
export function loadUiState(): unknown {
  return api?.getState();
}

export function saveUiState(state: unknown): void {
  api?.setState(state);
}
