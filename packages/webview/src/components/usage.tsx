import { type ReactNode, useEffect } from "react";
import { hasReset, isOver, type UsageWindow } from "@agent-coordinator/core";
import { send } from "../host";
import { useStore } from "../store";
import { Icon } from "./Icon";
import { clock } from "./time";
import { usePending } from "./usePending";

/** What is left of the plan, read again whenever something that shows it opens. */
export function usePlan() {
  useEffect(() => send({ type: "loadUsage" }), []);
  return useStore((s) => s.app?.usage ?? null);
}

const usedOf = (w: UsageWindow): number => (isOver(w) ? 0 : Math.round(w.usedPercent));

/** The plan's limits, for the numbers behind the ring in a message box. */
export function PlanDetails() {
  const usage = usePlan();
  if (usage?.state !== "plan") return null;
  return usage.windows.map((w) => (
    <div key={w.name} className="contents">
      <dt>{w.name}</dt>
      <dd>{usedOf(w)}% used</dd>
    </div>
  ));
}

/** From here on the bar warns. */
const NEARLY_OUT = 90;

/** How much of one limit is used, and when it starts over. */
export function UsageRow({ window: w }: { window: UsageWindow }) {
  const used = usedOf(w);
  return (
    <div className="set usage">
      <span className="grow">{w.name}</span>
      <span className="count">{used}% used</span>
      <span className={used >= NEARLY_OUT ? "meter warn" : "meter"} role="meter" aria-label={w.name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={used}>
        <i style={{ width: `${used}%` }} />
      </span>
      {w.resetsAt && <span className="muted small block">{isOver(w) ? "Has reset" : `Resets ${at(w.resetsAt)}`}</span>}
    </div>
  );
}

/** A time that is still to come, as the end of a sentence: "at 3:10 PM", "on Jan 2, 3:10 PM". */
export const at = (iso: string): string => `${new Date(iso).toDateString() === new Date().toDateString() ? "at" : "on"} ${clock(iso)}`;

/** Said wherever something waits for the plan: when it goes on, or that this is up to the user. */
export function goesOn(resumesAt: string | null, until: string | null): string {
  if (resumesAt) return hasReset(resumesAt) ? "It goes on as soon as there is room for it." : `It goes on by itself once the plan resets, ${at(resumesAt)}.`;
  if (!until) return "Codex did not say when there is more.";
  return hasReset(until) ? "The plan has reset since." : `The plan resets ${at(until)}.`;
}

/** The plan ran out in the middle of this: what happens next, and the user's say in it. */
export function Paused({
  until,
  resumesAt,
  blocked,
  onResume,
  onAuto,
  children,
}: {
  until: string | null;
  resumesAt: string | null;
  blocked: boolean;
  onResume: () => void;
  onAuto: (on: boolean) => void;
  children?: ReactNode;
}) {
  const [resuming, resume] = usePending(`${until}${resumesAt}`);
  // Choosing to wait for a reset that has passed would be the same as going on now.
  const canWait = until !== null && !hasReset(until);
  return (
    <section className="card" aria-label="Paused">
      <div className="card-head">
        <Icon name="pause" />
        <p className="grow">
          <strong>{until ? "Your Codex plan has run out." : "Codex's usage limit is reached."}</strong> {goesOn(resumesAt, until)}
        </p>
      </div>
      {children}
      <div className="row">
        <button
          type="button"
          className="btn btn-secondary"
          disabled={blocked || resuming}
          onClick={() => {
            resume();
            onResume();
          }}
        >
          {canWait || !until ? "Try now" : "Resume"}
        </button>
        {(resumesAt || canWait) && (
          <button type="button" className="btn btn-quiet" onClick={() => onAuto(!resumesAt)}>
            {resumesAt ? "Don't resume by itself" : "Resume when it resets"}
          </button>
        )}
      </div>
    </section>
  );
}
