import { type RefObject, useLayoutEffect, useRef } from "react";

/** How far each page was scrolled when it was last left. A page is built anew on every visit. */
export const scrolled = new Map<string, number>();

/** Props for the part of a page that scrolls, so that coming back shows what was there. */
export function useKeptScroll(page: string): { ref: RefObject<HTMLDivElement | null>; onScroll: () => void } {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (ref.current) ref.current.scrollTop = scrolled.get(page) ?? 0;
  }, [page]);
  return { ref, onScroll: () => void (ref.current && scrolled.set(page, ref.current.scrollTop)) };
}
