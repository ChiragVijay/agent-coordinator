import { count } from "@agent-coordinator/core";
import { useEffect, useState } from "react";
import { formatBytes } from "../components/format";
import { Icon } from "../components/Icon";
import { send } from "../host";
import { useStore } from "../store";

const POLICY: Record<string, string> = {
  onMerge: "Worktrees are removed when you merge a thread.",
  idle: "Worktrees are removed after a merge, and after a thread sits idle.",
  never: "Worktrees are only removed when you clean up here.",
};

/** Worktree disk use, the cleanup setting, and the worktrees that can go now. */
export function CleanupView() {
  const app = useStore((s) => s.app)!;
  const candidates = useStore((s) => s.cleanup);
  const busy = useStore((s) => s.busy);
  const go = useStore((s) => s.go);
  const [unticked, setUnticked] = useState<Set<string>>(new Set());
  // The sidebar can reopen straight onto this page (VS Code rebuilds hidden views).
  useEffect(() => {
    if (!useStore.getState().cleanup) send({ type: "listCleanup" });
  }, []);
  const u = app.worktreeUsage;
  const s = app.worktreeSettings;

  const removable = (candidates ?? []).filter((c) => !c.keptBecause);
  const chosen = removable.filter((c) => !unticked.has(c.threadId));
  const frees = chosen.reduce((sum, c) => sum + (c.bytes ?? 0), 0);

  return (
    <div className="stack pad">
      <header className="form-head">
        <button type="button" className="icon-btn" aria-label="Back to threads" onClick={() => go({ cleanup: false })}>
          <Icon name="back" />
        </button>
        <h1>Worktrees</h1>
      </header>
      {u && (
        <section className="card">
          <div className="card-title">
            <Icon name="folder" />
            {formatBytes(u.bytes)} of {formatBytes(u.maxBytes)} · {u.count} of {count(u.maxCount, "worktree")}
          </div>
          <Meter value={u.bytes ?? 0} max={u.maxBytes} />
          <p className="small muted">
            {POLICY[s.cleanup]} {s.deleteMergedBranches ? "Merged branches go with them." : "Branches are kept."} A worktree with
            uncommitted changes is always kept.{" "}
            <button type="button" className="link" onClick={() => send({ type: "openWorktreeSettings" })}>
              Change in Settings
            </button>
          </p>
        </section>
      )}
      <section className="stack">
        <h2 className="field-label">CLEAN UP NOW</h2>
        {candidates === null ? (
          <p className="muted">Looking…</p>
        ) : candidates.length === 0 ? (
          <p className="muted">Nothing to clean up: no merged, archived or long-idle threads have a worktree.</p>
        ) : (
          <ul className="cleanup-list">
            {candidates.map((c) => (
              <li key={c.threadId}>
                <label className="check" data-disabled={!!c.keptBecause}>
                  <input
                    type="checkbox"
                    disabled={!!c.keptBecause}
                    checked={!c.keptBecause && !unticked.has(c.threadId)}
                    onChange={(e) => {
                      const next = new Set(unticked);
                      if (e.target.checked) next.delete(c.threadId);
                      else next.add(c.threadId);
                      setUnticked(next);
                    }}
                  />
                  <span className="grow col">
                    <span>{c.name}</span>
                    <span className="small muted">{c.keptBecause ? `Kept: ${c.keptBecause}` : c.reason}</span>
                  </span>
                  <span className="mono small">{formatBytes(c.bytes)}</span>
                </label>
              </li>
            ))}
          </ul>
        )}
        <p className="hint">
          <Icon name="shield" size={12} />
          Running threads are never listed. Removing a worktree keeps the thread, and it comes back when you use the thread again.
        </p>
        <div className="row">
          <button
            type="button"
            className="btn"
            disabled={chosen.length === 0 || !!busy}
            onClick={() => send({ type: "cleanUp", ids: chosen.map((c) => c.threadId) })}
          >
            Remove {chosen.length}
            {frees > 0 && ` · frees ${formatBytes(frees)}`}
          </button>
          <button type="button" className="btn btn-ghost" onClick={() => go({ cleanup: false })}>
            Done
          </button>
        </div>
      </section>
    </div>
  );
}

export function Meter({ value, max }: { value: number; max: number }) {
  const pct = Math.min(100, Math.round((value / max) * 100));
  return (
    <div className="meter" data-warn={pct >= 80} role="meter" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
      <span style={{ width: `${pct}%` }} />
    </div>
  );
}
