import { Icon } from "./Icon";

const ARCS = [
  "M17.899 6.304A8.2 8.2 0 0 1 17.899 17.696",
  "M13.984 19.956A8.2 8.2 0 0 1 4.118 14.260",
  "M4.118 9.740A8.2 8.2 0 0 1 13.984 4.044",
];

/** What a thread's ring says. "needs-you" is the one sign, everywhere, that something waits for the user. */
export type Mark = keyof typeof LOOKS | "Stopped" | "Merge failed";

/**
 * The ring from the logo: spinning blue while there is work in progress, amber when it needs
 * you, grey when done, an empty core when it waits its turn, was not started or is archived, two bars when it is paused. A thread that broke, or whose merge failed, has
 * no ring: it shows the sign that every problem has.
 */
export function Ring({ mark }: { mark: Mark }) {
  if (mark === "Stopped" || mark === "Merge failed") {
    return (
      <span className="ring failed" role="img" aria-label={mark}>
        <Icon name="alert" />
      </span>
    );
  }
  const look = LOOKS[mark];
  return (
    <svg className={`ring ring-${mark}`} width={16} height={16} viewBox="0 0 24 24" role="img" aria-label={look.label}>
      {ARCS.map((d, i) => (
        <path key={d} d={d} fill="none" stroke={look.arcs[i]} strokeWidth="2.6" strokeLinecap="round" />
      ))}
      {mark === "paused" ? (
        <path d="M10 9v6M14 9v6" stroke={look.core} strokeWidth="2" strokeLinecap="round" />
      ) : (
        <circle cx="12" cy="12" r="3.4" fill={look.core} stroke={look.core === "none" ? QUIET : "none"} strokeWidth="1.6" />
      )}
    </svg>
  );
}

const QUIET = "color-mix(in srgb, var(--fg) 30%, transparent)";
const LOOKS = {
  running: { label: "Working", arcs: ["var(--run)", "var(--run)", "var(--run)"], core: "var(--run)" },
  "needs-you": { label: "Needs you", arcs: ["var(--needs-you)", QUIET, QUIET], core: "var(--needs-you)" },
  done: { label: "Done", arcs: [QUIET, QUIET, QUIET], core: "var(--muted)" },
  queued: { label: "Queued", arcs: [QUIET, QUIET, QUIET], core: "none" },
  "not-started": { label: "Not started", arcs: [QUIET, QUIET, QUIET], core: "none" },
  paused: { label: "Paused", arcs: [QUIET, QUIET, QUIET], core: "var(--muted)" },
  archived: { label: "Archived", arcs: [QUIET, QUIET, QUIET], core: "none" },
} satisfies Record<string, { label: string; arcs: [string, string, string]; core: string }>;
