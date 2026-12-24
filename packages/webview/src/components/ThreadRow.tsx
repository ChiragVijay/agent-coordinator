import type { Thread } from "@agent-coordinator/core";
import type { Screen } from "../screen";
import { useStore } from "../store";
import { Ago } from "./Ago";
import { Ring } from "./Ring";
import { readyToReview, standing } from "./threads";

/**
 * A thread as a link: its ring, its name and where it stands, kept live. The thread list, the
 * "needs you" strip and a suggestion that was taken all show threads this way.
 */
export function ThreadRow({ thread: t, to, compact = false }: { thread: Thread; to: Screen; compact?: boolean }) {
  const go = useStore((s) => s.go);
  const stats = useStore((s) => s.app?.stats[t.id]);
  const elsewhere = useStore((s) => s.app?.elsewhere.includes(t.id) ?? false);
  const activity = useStore((s) => s.live[t.id]?.activity ?? null);
  return (
    <button type="button" className={compact ? "thread-row compact" : "thread-row"} onClick={() => go(to)}>
      <Ring status={t.status} />
      <span className="thread-row-text">
        <span className="name">{t.name}</span>
        <span className="sub">{standing(t, stats, elsewhere, activity)}</span>
      </span>
      {!compact && (
        <span className="thread-row-side">
          <Ago ts={t.updatedAt} />
          {stats && readyToReview(t, stats) && <DiffCount {...stats} />}
        </span>
      )}
    </button>
  );
}

/** Lines added and removed. A side with none is left out. */
export function DiffCount({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="mono small">
      {added > 0 && <span className="add">+{added}</span>} {removed > 0 && <span className="del">−{removed}</span>}
    </span>
  );
}
