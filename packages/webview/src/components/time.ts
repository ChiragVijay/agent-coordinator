/** How long something took: 48s, 2m 14s, 1h 3m. */
export function lasted(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
  return m % 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m / 60}h`;
}

/** The time of day, with the date when that was not today. */
export function clock(iso: string, now = new Date()): string {
  const d = new Date(iso);
  const today = d.toDateString() === now.toDateString();
  return d.toLocaleString(undefined, { ...(!today && { month: "short", day: "numeric" }), hour: "numeric", minute: "2-digit" });
}

/** Compact relative time: now, 2m, 18m, 2h, 1d, then a date after a month. */
export function ago(iso: string | null, now = Date.now()): string {
  if (!iso) return "";
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 45) return "now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.round(h / 24);
  return d < 30 ? `${d}d` : new Date(iso).toLocaleDateString();
}

/** The same as part of a sentence, where "18m" alone could be how long something took: "Done 18m ago". */
export function agoInWords(iso: string | null, now = Date.now()): string {
  const text = ago(iso, now);
  if (text === "now") return "just now";
  return /^\d+[mhd]$/.test(text) ? `${text} ago` : text;
}
