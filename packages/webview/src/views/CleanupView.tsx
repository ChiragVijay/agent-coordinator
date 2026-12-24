import { useEffect, useState } from "react";
import type { WorktreeSettings } from "@agent-coordinator/core";
import { formatBytes } from "../components/format";
import { Icon } from "../components/Icon";
import { usePending } from "../components/usePending";
import { send } from "../host";
import { useStore } from "../store";

/** Worktree disk use, what is removed on its own, and the worktrees that can go now. */
export function CleanupView() {
  const u = useStore((s) => s.app?.worktreeUsage);
  const settings = useStore((s) => s.app!.worktreeSettings);
  const candidates = useStore((s) => s.cleanup);
  const go = useStore((s) => s.go);
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(new Set());
  const [removing, remove] = usePending(candidates);
  useEffect(() => {
    send({ type: "listCleanup" });
  }, []);

  const removable = (candidates ?? []).filter((c) => !c.keptBecause);
  const chosen = removable.filter((c) => !unticked.has(c.threadId));
  const frees = chosen.reduce((sum, c) => sum + (c.bytes ?? 0), 0);
  const toggle = (id: string) => {
    const next = new Set(unticked);
    if (!next.delete(id)) next.add(id);
    setUnticked(next);
  };

  return (
    <div className="screen">
      <header className="page-head">
        <button type="button" className="icon-btn" aria-label="Back to threads" onClick={() => go({ at: "threads" })}>
          <Icon name="back" />
        </button>
        <h1>Clean up worktrees</h1>
      </header>
      <div className="scroll pad stack">
        <p className="muted">
          Each thread works in its own copy of the repo. Removing one frees the space and keeps the thread; the copy comes back if
          you use the thread again.
        </p>
        {candidates === null ? (
          <p className="muted">Looking…</p>
        ) : candidates.length === 0 ? (
          <p>Nothing to clean up. Merged, archived and long-idle threads show here while they still have a copy.</p>
        ) : (
          <ul className="cleanup-list">
            {candidates.map((c) => (
              <li key={c.threadId}>
                <label className="check" data-disabled={!!c.keptBecause}>
                  <input
                    type="checkbox"
                    disabled={!!c.keptBecause || removing}
                    checked={!c.keptBecause && !unticked.has(c.threadId)}
                    onChange={() => toggle(c.threadId)}
                  />
                  <span className="grow">
                    {c.name}
                    <span className="muted small block">{c.keptBecause ? `Kept: ${c.keptBecause}` : c.reason}</span>
                  </span>
                  <span className="mono small">{formatBytes(c.bytes)}</span>
                </label>
              </li>
            ))}
          </ul>
        )}
        {removable.length > 0 && (
          <div className="row">
            <button
              type="button"
              className="btn"
              disabled={!chosen.length || removing}
              onClick={() => {
                remove();
                send({ type: "cleanUp", ids: chosen.map((c) => c.threadId) });
              }}
            >
              {removing ? "Removing…" : `Remove ${chosen.length}${frees ? ` and free ${formatBytes(frees)}` : ""}`}
            </button>
          </div>
        )}
        <p className="muted small">
          {u && `In use: ${u.count} of ${u.maxCount} worktrees, ${formatBytes(u.bytes)} of ${formatBytes(u.maxBytes)}. `}
          {policy(settings)}{" "}
          <button type="button" className="link" onClick={() => send({ type: "openWorktreeSettings" })}>
            Change
          </button>
        </p>
      </div>
    </div>
  );
}

function policy(s: WorktreeSettings): string {
  switch (s.cleanup) {
    case "onMerge":
      return "They are removed when you merge.";
    case "idle":
      return `They are removed when you merge, or after ${s.idleDays} idle days.`;
    default:
      return "They are only removed when you do it here.";
  }
}
