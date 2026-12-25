import { useState } from "react";
import { useStore } from "../store";

/**
 * For a button whose click the host answers later: pending from `start()` until `until` changes
 * (the answer) or the host reports an error, so one click is never sent twice.
 */
export function usePending(until?: unknown): [pending: boolean, start: () => void] {
  const errorSeq = useStore((s) => s.errorSeq);
  const [from, setFrom] = useState<{ until: unknown; errorSeq: number } | null>(null);
  return [from !== null && from.until === until && from.errorSeq === errorSeq, () => setFrom({ until, errorSeq })];
}
