import { useCallback, useRef, useState } from "react";
import { count, type Thread } from "@agent-coordinator/core";
import type { Screen } from "../screen";
import { useStore } from "../store";
import { Ago } from "./Ago";
import { Icon, type IconName } from "./Icon";
import { ContextMenu, type Point } from "./Menu";
import { RenameField } from "./RenameField";
import { Ring } from "./Ring";
import { archive, can, restore, settle, taskMenu } from "./taskActions";
import { cardState, markOf, standing, useNow, type Want, wants } from "./threads";
import { usePending } from "./usePending";

/**
 * A thread as a link: its ring, its name and where it stands, kept live. The task list, the
 * "needs you" strip and the cards on Home all show threads this way, with the same menu on a
 * right-click. In the list, what is done most often is on the row too, under the pointer.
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
  const may = can(now, t);
  const [menu, setMenu] = useState<Point | null>(null);
  const [renaming, setRenaming] = useState(false);
  const row = useRef<HTMLDivElement>(null);
  const [acting, act] = usePending(`${t.status} ${t.markedDone}`);
  const link = () => row.current?.querySelector<HTMLElement>(".thread-row");
  const closeMenu = useCallback((refocus: boolean) => {
    setMenu(null);
    if (refocus) row.current?.querySelector<HTMLElement>(".thread-row")?.focus();
  }, []);
  /** A button on the row. The menu has the same for the keyboard. */
  const button = (label: string, icon: IconName, run: (t: Thread) => void) => (
    <button
      type="button"
      className="icon-btn"
      tabIndex={-1}
      aria-label={`${label}: ${t.name}`}
      title={label}
      disabled={acting}
      onClick={() => {
        act();
        run(t);
      }}
    >
      <Icon name={icon} />
    </button>
  );

  if (renaming) {
    return (
      <div className="task-row" ref={row}>
        <div className="thread-row">
          <Ring mark={mark} />
          <RenameField
            thread={t}
            onDone={(byKey) => {
              setRenaming(false);
              if (byKey) requestAnimationFrame(() => link()?.focus());
            }}
          />
        </div>
      </div>
    );
  }
  return (
    <div
      className={menu ? "task-row active" : "task-row"}
      ref={row}
      onContextMenu={(e) => {
        // The menu is a child of this row in React, though not on the page.
        if (!row.current?.contains(e.target as Node)) return;
        e.preventDefault();
        const box = row.current.getBoundingClientRect();
        // From the keyboard there is no pointer to open it at.
        setMenu(e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : { x: box.left + 32, y: box.bottom });
      }}
    >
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
      {!card && !want && (may.settle || may.archive || may.restore) && (
        <span className="row-actions">
          {may.settle && button("Mark as done", "check", settle)}
          {may.archive && button("Archive", "archive", archive)}
          {may.restore && button("Restore", "undo", restore)}
        </span>
      )}
      {menu && (
        <ContextMenu
          label={`Actions for ${t.name}`}
          at={menu}
          close={closeMenu}
          items={taskMenu(now, t, { rename: () => setRenaming(true), review: { at: "review", id: t.id, direct: true, ...(card || want ? { from: "chat" } : {}) } })}
        />
      )}
    </div>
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
