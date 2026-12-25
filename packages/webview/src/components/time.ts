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
