import type { Thread } from "@agent-coordinator/core";
import type { Screen } from "../screen";
import { useStore } from "../store";
import { Ago } from "./Ago";
import { Ring } from "./Ring";
import { markOf, standing, type Want, wants } from "./threads";

/**
 * A thread as a link: its ring, its name and where it stands, kept live. The thread list, the
 * "needs you" strip and a suggestion that was taken all show threads this way.
 */
export function ThreadRow({
  thread: t,
  to,
  name = t.name,
  want,
}: {
  thread: Thread;
  to: Screen;
  name?: string;
  /** Says only what it wants from the user, in one line. */
  want?: Want;
}) {
  const go = useStore((s) => s.go);
  const app = useStore((s) => s.app)!;
  const activity = useStore((s) => s.live[t.id]?.activity ?? null);
  const stats = app.stats[t.id];
  return (
    <button type="button" className="thread-row" title={name} onClick={() => go(to)}>
      <Ring mark={markOf(app, t)} />
      {want ? (
        <>
          <span className="cut grow">{name}</span>
          <span className="muted small">{want}</span>
        </>
      ) : (
        <>
          <span className="grow">
            <span className="sub">
              <span className="cut grow">{name}</span>
              <Ago ts={t.updatedAt} />
            </span>
            <span className="sub muted small">
              <span className="cut grow">{standing(t, stats, app.elsewhere.includes(t.id), activity)}</span>
              {stats && wants(app, t) === "Ready to review" && <DiffCount {...stats} />}
            </span>
          </span>
        </>
      )}
    </button>
  );
}

/** Lines added and removed. A side with none is left out. */
export function DiffCount({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="count">
      {added > 0 && <span className="added">+{added}</span>} {removed > 0 && <span className="removed">−{removed}</span>}
    </span>
  );
}
