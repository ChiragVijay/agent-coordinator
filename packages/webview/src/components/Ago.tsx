import { useSyncExternalStore } from "react";
import { ago, agoInWords } from "./time";

/** One timer for every time on the page; each re-renders only when its own words change. */
const watchers = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;

function subscribe(fn: () => void): () => void {
  watchers.add(fn);
  timer ??= setInterval(() => {
    for (const w of watchers) w();
  }, 30_000);
  return () => {
    watchers.delete(fn);
    if (watchers.size) return;
    clearInterval(timer);
    timer = undefined;
  };
}

/** When something happened, kept current while it is on screen. */
export function Ago({ ts, inWords = false }: { ts: string; inWords?: boolean }) {
  const text = useSyncExternalStore(subscribe, () => (inWords ? agoInWords : ago)(ts));
  return (
    <time className="muted count" dateTime={ts} title={new Date(ts).toLocaleString()}>
      {text}
    </time>
  );
}
