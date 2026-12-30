import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
mkdirSync("shots", { recursive: true });
spawn("google-chrome", ["--headless=new", "--no-sandbox", "--remote-debugging-port=9333", "--force-device-scale-factor=2", "--user-data-dir=/tmp/shot", "about:blank"], { stdio: "ignore" });
let page;
for (let i = 0; i < 60 && !page; i++) { await wait(500); page = await fetch("http://127.0.0.1:9333/json").then((r) => r.json()).then((l) => l.find((t) => t.type === "page")).catch(() => null); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let n = 0;
const open = new Map();
ws.onmessage = (e) => { const m = JSON.parse(e.data); open.get(m.id)?.(m.result); };
const cdp = (method, params = {}) => new Promise((r) => { open.set(++n, r); ws.send(JSON.stringify({ id: n, method, params })); });
await cdp("Emulation.setDeviceMetricsOverride", { width: 380, height: 560, deviceScaleFactor: 2, mobile: false });
const shots = [["1-queued", "?thread=store-docs"], ["2-taken-back", "?thread=store-docs", "Take back"], ["3-working", "?thread=event-log-store&queue=next"], ["4-list", "?thread=store-docs", "Take back", "threads"]];
for (const [name, search, click, list] of shots) {
  await cdp("Page.navigate", { url: `http://localhost:5173/${search}` });
  await wait(3500);
  const press = (label) => cdp("Runtime.evaluate", { expression: `[...document.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent).trim().startsWith(${JSON.stringify(label)}))?.click()` });
  if (click) { await press(click); await wait(700); }
  if (list) { await press("Back"); await wait(700); }
  const { data } = await cdp("Page.captureScreenshot", { format: "png" });
  writeFileSync(`shots/${name}.png`, Buffer.from(data, "base64"));
}
process.exit(0);
