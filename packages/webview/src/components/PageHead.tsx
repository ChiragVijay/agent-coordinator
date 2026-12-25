import type { ReactNode } from "react";
import { Icon } from "./Icon";
import { type Mark, Ring } from "./Ring";

/** The bar of a page that was opened from another one: the way back, what this is, and rare actions. */
export function PageHead({
  back,
  onBack,
  mark,
  title,
  sub,
  children,
}: {
  /** Where the button goes: "Back to threads". */
  back: string;
  onBack: () => void;
  mark?: Mark | undefined;
  title: ReactNode;
  sub?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header className="page-head">
      <button type="button" className="icon-btn" aria-label={back} title={back} onClick={onBack}>
        <Icon name="back" />
      </button>
      {mark && <Ring mark={mark} />}
      <div className="page-title grow">
        {typeof title === "string" ? (
          <h1 className="cut" title={title}>
            {title}
          </h1>
        ) : (
          title
        )}
        {sub && <div className="muted small cut">{sub}</div>}
      </div>
      {children}
    </header>
  );
}
