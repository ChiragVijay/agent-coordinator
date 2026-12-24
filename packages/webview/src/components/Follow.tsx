import { type ReactNode, useEffect, useRef, useState } from "react";
import { Icon } from "./Icon";

/**
 * A scrolling conversation that stays at its end as it grows, but only while the reader is
 * there. Scrolling up, or opening something to read, stops it; "Latest" goes back.
 */
export function Follow({ label, children }: { label: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const lastTop = useRef(0);
  const [away, setAway] = useState(false);

  const toEnd = () => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  };
  const measure = () => {
    const el = box.current;
    if (!el) return;
    // Any move up counts, however small: a slow scroll must not be pulled back down.
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 2) atEnd.current = true;
    else if (el.scrollTop < lastTop.current) atEnd.current = false;
    lastTop.current = el.scrollTop;
    setAway(!atEnd.current);
  };

  useEffect(() => {
    const resized = new ResizeObserver(() => {
      if (atEnd.current) toEnd();
      measure();
    });
    if (box.current) resized.observe(box.current);
    if (content.current) resized.observe(content.current);
    return () => resized.disconnect();
  }, []);

  return (
    <div className="follow">
      <div
        ref={box}
        className="scroll"
        role="region"
        aria-label={label}
        tabIndex={0}
        onScroll={measure}
        onClickCapture={(e) => {
          if ((e.target as Element).closest("[aria-expanded]")) atEnd.current = false;
        }}
      >
        <div ref={content} className="conversation">
          {children}
        </div>
      </div>
      {away && (
        <button
          type="button"
          className="btn btn-secondary latest"
          onClick={() => {
            atEnd.current = true;
            toEnd();
            box.current?.focus({ preventScroll: true });
          }}
        >
          <Icon name="down" />
          Latest
        </button>
      )}
    </div>
  );
}
