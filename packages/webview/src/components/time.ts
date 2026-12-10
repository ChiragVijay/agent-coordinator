/** Compact relative time, as in the design: now, 2m, 18m, 2h, 1d, then a date after a month. */
export function ago(iso: string | null, now = Date.now()): string {
  if (!iso) return "";
  return relativeAge(iso, now) ?? new Date(iso).toLocaleDateString();
}

/** The same age as a phrase for running text: "just now", "18m ago", "on 1/2/2026". */
export function agoPhrase(iso: string, now = Date.now()): string {
  const age = relativeAge(iso, now);
  if (age === "now") return "just now";
  return age ? `${age} ago` : `on ${new Date(iso).toLocaleDateString()}`;
}

/** now, 2m, 2h or 3d; null once it is a month or more old. */
function relativeAge(iso: string, now: number): string | null {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 45) return "now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d}d`;
  return null;
}
