/**
 * Runs the real app against the dev host's sample data in a small DOM, and collects every
 * complaint: a thrown error, a React warning or anything else on the console.
 */
import { StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { vi } from "vitest";
import { App } from "../src/App";
import { installDevHost } from "../src/devHost";
import { onHostMessage, send } from "../src/host";
import { useStore } from "../src/store";

/**
 * Chromium's scroll methods return a Promise now, and an effect that passes one on as its cleanup
 * takes the whole page down. This DOM returns nothing, so it is made to do the same.
 */
for (const name of ["scrollIntoView", "scrollTo", "scrollBy", "scroll"] as const) {
  Element.prototype[name] = (() => Promise.resolve()) as never;
}

let root: Root | null = null;
export const problems: string[] = [];

/** Opens the app the way the dev preview does, at a URL's search part. */
export async function open(search: string): Promise<void> {
  // Time is under the test's control; React's own scheduling is left alone. It starts at noon, as
  // "later today" in the sample data is tomorrow when the tests run late in the evening.
  vi.useFakeTimers({ now: new Date().setHours(12, 0, 0, 0), toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  problems.length = 0;
  for (const level of ["error", "warn"] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => void problems.push(args.map(String).join(" ")));
  }
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  useStore.setState(useStore.getInitialState(), true);
  installDevHost(search);
  await render();
}

/** Opens the page again while the host goes on, as when the sidebar is hidden and shown. */
export async function reopen(): Promise<void> {
  root?.unmount();
  const { screen, drafts, unsure, sending } = useStore.getState();
  useStore.setState({ ...useStore.getInitialState(), screen, drafts, unsure: { ...unsure, ...sending } }, true);
  await render();
}

async function render(): Promise<void> {
  onHostMessage((msg) => useStore.getState().onHost(msg));
  const el = document.createElement("div");
  document.body.replaceChildren(el);
  root = createRoot(el, { onUncaughtError: (err) => problems.push(String(err)) });
  root.render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
  send({ type: "ready" });
  await pass(200);
}

export async function close(): Promise<void> {
  root?.unmount();
  root = null;
  await pass(50);
  vi.useRealTimers();
  vi.restoreAllMocks();
}

/** Lets time go by, a little at a time so React keeps up with the dev host. */
export async function pass(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 20) {
    await vi.advanceTimersByTimeAsync(Math.min(20, left));
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
  }
}

export const text = () => document.body.textContent ?? "";

/** What a screen reader calls a control. */
export function nameOf(el: Element): string {
  const label = (el as HTMLInputElement).labels?.[0]?.cloneNode(true) as HTMLElement | undefined;
  for (const field of label?.querySelectorAll("input, textarea") ?? []) field.remove();
  return (el.getAttribute("aria-label") ?? (label ?? el).textContent ?? "").trim();
}

export function control(name: string | RegExp): HTMLElement {
  const all = [...document.querySelectorAll<HTMLElement>("button, input, textarea, summary")];
  // The sheet makes the page behind it unreachable, and is looked at first.
  const found = all.toReversed().find((el) => (typeof name === "string" ? nameOf(el) === name : name.test(nameOf(el))));
  if (!found) throw new Error(`No control called ${name}. There are: ${all.map(nameOf).join(" | ")}`);
  return found;
}

export async function click(name: string | RegExp): Promise<void> {
  const el = control(name);
  if ((el as HTMLButtonElement).disabled) throw new Error(`${nameOf(el)} is disabled`);
  el.focus();
  el.click();
  await pass(50);
}

export async function type(name: string | RegExp, value: string): Promise<void> {
  const el = control(name) as HTMLTextAreaElement;
  // React listens for changes through the element's own setter.
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  await pass(20);
}

export async function press(name: string | RegExp, key: string): Promise<void> {
  control(name).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  await pass(50);
}
