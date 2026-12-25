import { count, type Thread } from "@agent-coordinator/core";
import type { Screen } from "../screen";
import { useStore } from "../store";
import { Ago } from "./Ago";
import { Ring } from "./Ring";
import { cardState, markOf, standing, useNow, type Want, wants } from "./threads";

/**
 * A thread as a link: its ring, its name and where it stands, kept live. The task list, the
 * "needs you" strip and the cards on Home all show threads this way.
 */
export function ThreadRow({
  thread: t,
  to,
  want,
  card = false,
}: {
  thread: Thread;
  to: Screen;
  /** Says only what it wants from the user, in one line. */
  want?: Want;
  /** On Home, where no heading says what state it is in. "brief" is one line: the full card is further down. */
  card?: boolean | "brief";
}) {
  const go = useStore((s) => s.go);
  const now = useNow();
  const activity = useStore((s) => s.live[t.id]?.activity ?? null);
  const stats = now.app.stats[t.id];
  const mark = markOf(now, t);
  const ready = wants(now, t) === "Ready to review";
  // In the list, the heading above it says that it is queued.
  const state = want ?? (card ? cardState(now, t) : mark === "queued" && "");
  // Under a card that says "Done" there is nothing to add: the coordinator has told what came of it.
  const more = !want && card !== "brief" && !(card && (mark === "done" || mark === "archived"));
  return (
    <button type="button" className="thread-row" data-task={t.id} title={t.name} onClick={() => go(to)}>
      <Ring mark={mark} />
      <span className="grow">
        <span className="sub">
          <span className="cut grow">{t.name}</span>
          {typeof state === "string" ? <span className="muted small">{state}</span> : <Ago ts={t.updatedAt} />}
        </span>
        {more && (
          <span className="sub muted small">
            <span className="cut grow">{card && ready && stats ? count(stats.files, "file") : standing(now, t, activity)}</span>
            {stats && ready && <DiffCount {...stats} />}
          </span>
        )}
      </span>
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
