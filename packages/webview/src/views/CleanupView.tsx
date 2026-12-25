import { useEffect, useState } from "react";
import { formatBytes } from "../components/format";
import { PageHead } from "../components/PageHead";
import { usePending } from "../components/usePending";
import { send } from "../host";
import { back, backLabel, over, type Screen } from "../screen";
import { useStore } from "../store";

/** How much room the tasks' copies of the repo take, and which of them can go now. */
export function CleanupView({ screen }: { screen: Screen }) {
  const u = useStore((s) => s.app?.worktreeUsage);
  const removes = useStore((s) => s.app!.settings.removeAfterMerge);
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
      <PageHead back={backLabel(screen)} onBack={() => go(back(screen))} title="Clean up" />
      <div className="scroll pad stack">
        {candidates === null ? (
          <p className="muted">Looking…</p>
        ) : candidates.length === 0 ? (
          <>
            <p>Nothing to clean up.</p>
            <p className="muted">Tasks that are merged, archived or idle for a week show here while they still have their own copy of the repo.</p>
          </>
        ) : (
          <>
            <p>Removing a task's copy of the repo frees its space and keeps the task. The copy comes back if you use the task again.</p>
            <ul className="cards">
              {candidates.map((c) => (
                <li key={c.threadId} className="card">
                  {c.keptBecause ? (
                    <div className="check">
                      <span className="grow">
                        {c.name}
                        <span className="muted small block">
                          Kept: {c.keptBecause}.{" "}
                          <button type="button" className="link" onClick={() => go({ at: "thread", id: c.threadId })}>
                            Open task
                          </button>
                        </span>
                      </span>
                      <span className="muted count">{formatBytes(c.bytes)}</span>
                    </div>
                  ) : (
                    <label className="check">
                      <input type="checkbox" disabled={removing} checked={!unticked.has(c.threadId)} onChange={() => toggle(c.threadId)} />
                      <span className="grow">
                        {c.name}
                        <span className="muted small block">{c.reason}</span>
                      </span>
                      <span className="muted count">{formatBytes(c.bytes)}</span>
                    </label>
                  )}
                </li>
              ))}
            </ul>
          </>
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
          {u && `${u.count} ${u.count === 1 ? "copy" : "copies"} on disk, ${formatBytes(u.bytes)}. `}
          {removes ? "They are removed when you merge. " : "They stay after a merge. "}
          <button type="button" className="link" onClick={() => go(over("settings", screen))}>
            Settings
          </button>
        </p>
      </div>
    </div>
  );
}
