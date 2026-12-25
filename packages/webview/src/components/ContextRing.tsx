import type { ReactNode } from "react";
import type { ThreadUsage } from "@agent-coordinator/core";
import { formatTokens } from "./format";
import { Popover } from "./Popover";

/** From here on the ring warns: the agent will soon have to shorten the conversation. */
const NEARLY_FULL = 80;
const AROUND = 2 * Math.PI * 6;

/** How full the conversation is, as a ring that fills up, with the numbers behind it on request. */
export function ContextRing({ usage: u, who, fresh, children }: { usage: ThreadUsage | null; who: string; fresh: string; children?: ReactNode }) {
  if (!u?.contextWindow) return null;
  const percent = Math.min(100, Math.round((u.contextTokens / u.contextWindow) * 100));
  const label = `Conversation ${percent}% full`;
  return (
    <Popover
      label={label}
      className={percent >= NEARLY_FULL ? "tool-btn context warn" : "tool-btn context"}
      button={
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <circle cx="8" cy="8" r="6" opacity="0.25" />
          <circle cx="8" cy="8" r="6" strokeLinecap="round" strokeDasharray={`${(AROUND * percent) / 100} ${AROUND}`} transform="rotate(-90 8 8)" />
        </svg>
      }
    >
      {() => (
        <div className="popover pad-pop" role="region" aria-label="Usage">
          <strong>{label}</strong>
          <p className="muted small">
            When it is full, {who} shortens the older parts to go on and can lose detail. {fresh}
          </p>
          <dl className="small">
            <dt>In mind now</dt>
            <dd>
              {formatTokens(u.contextTokens)} of {formatTokens(u.contextWindow!)} tokens
            </dd>
            <dt>Used in total</dt>
            <dd>{formatTokens(u.total.total)} tokens</dd>
            {children}
          </dl>
        </div>
      )}
    </Popover>
  );
}
