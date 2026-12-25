import { type ReactNode, useState, useSyncExternalStore } from "react";
import { unwrapped } from "./command";
import { Icon } from "./Icon";
import { Ring } from "./Ring";
import { lasted } from "./time";

const everySecond = (fn: () => void) => {
  const timer = setInterval(fn, 1000);
  return () => clearInterval(timer);
};

function Elapsed({ since, waited }: { since: string; waited: number }) {
  const text = useSyncExternalStore(everySecond, () => lasted(Date.now() - Date.parse(since) - waited));
  return <> for {text}</>;
}

/** An agent at work: for how long, and what it is doing right now. */
export function Working({
  since,
  waited = 0,
  doing,
}: {
  /** When it was asked, once that is known. */
  since: string | null;
  /** How much of the time since then it waited for the user, in milliseconds. */
  waited?: number;
  doing: string | null;
}) {
  const now = doing && unwrapped(doing);
  return (
    <div className="event activity" title={now ?? undefined}>
      <Ring mark="running" />
      <span className="cut count">
        Working
        {since && <Elapsed since={since} waited={waited} />}
        {now && ` · ${now}`}
      </span>
    </div>
  );
}

/** What an agent did on the way to its answer: one line, with the rest behind it. */
export function Worked({ ms, more, children }: { ms: number; more?: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" className="line-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="chevron" />
        <span>
          Worked for {lasted(ms)} {more}
        </span>
      </button>
      {open && <ul className="step-list">{children}</ul>}
    </div>
  );
}
