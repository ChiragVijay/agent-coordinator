import type { ThreadStatus } from "@agent-coordinator/core";

const ARCS = [
  "M17.899 6.304A8.2 8.2 0 0 1 17.899 17.696",
  "M13.984 19.956A8.2 8.2 0 0 1 4.118 14.260",
  "M4.118 9.740A8.2 8.2 0 0 1 13.984 4.044",
];

/**
 * The thread status ring from the logo: spinning blue while running, one amber arc that
 * pulses when it needs you, quiet grey when idle, an empty core when paused or archived.
 */
export function Ring({ status, size = 16 }: { status: ThreadStatus; size?: number }) {
  const look = LOOKS[status];
  return (
    <svg
      className={`ring ring-${status}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      role="img"
      aria-label={LABELS[status]}
    >
      {ARCS.map((d, i) => (
        <path key={d} d={d} fill="none" stroke={look.arcs[i]} strokeWidth="2.6" strokeLinecap="round" />
      ))}
      <circle cx="12" cy="12" r="3.2" fill={look.core} stroke={look.coreStroke} strokeWidth="1.4" />
    </svg>
  );
}

const mute = "var(--ac-line-2)";
const LOOKS: Record<ThreadStatus, { arcs: [string, string, string]; core: string; coreStroke: string }> = {
  running: { arcs: ["var(--ac-run)", "var(--ac-run)", "var(--ac-run)"], core: "var(--ac-run)", coreStroke: "none" },
  "awaiting-approval": { arcs: ["var(--ac-wait)", mute, mute], core: "var(--ac-wait)", coreStroke: "none" },
  idle: { arcs: [mute, mute, mute], core: "var(--ac-muted)", coreStroke: "none" },
  paused: { arcs: [mute, mute, mute], core: "none", coreStroke: "var(--ac-muted)" },
  archived: { arcs: [mute, mute, mute], core: "none", coreStroke: mute },
};

export const LABELS: Record<ThreadStatus, string> = {
  running: "Running",
  "awaiting-approval": "Needs approval",
  idle: "Idle",
  paused: "Paused",
  archived: "Archived",
};
