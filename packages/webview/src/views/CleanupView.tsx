import { useEffect, useState } from "react";
import type { WorktreeSettings } from "@agent-coordinator/core";
import { formatBytes } from "../components/format";
import { PageHead } from "../components/PageHead";
import { usePending } from "../components/usePending";
import { send } from "../host";
import { useStore } from "../store";

/** How much room the threads' copies of the repo take, which of them can go now, and which go on their own. */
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
      <PageHead back="Back to threads" onBack={() => go({ at: "threads" })} title="Clean up" />
      <div className="scroll pad stack">
        {candidates === null ? (
          <p className="muted">Looking…</p>
        ) : candidates.length === 0 ? (
          <>
            <p>Nothing to clean up.</p>
            <p className="muted">Merged, archived and long-idle threads show here while they still have their own copy of the repo.</p>
          </>
        ) : (
          <>
            <p>Removing a thread's copy of the repo frees its space and keeps the thread. The copy comes back if you use the thread again.</p>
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
                            Open thread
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
          {u && `${u.count} of ${u.maxCount} copies in use, ${formatBytes(u.bytes)} of ${formatBytes(u.maxBytes)}. `}
          {policy(settings)}{" "}
          <button type="button" className="link" onClick={() => send({ type: "openWorktreeSettings" })}>
            Change when they are removed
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
