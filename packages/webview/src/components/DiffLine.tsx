import type { ReactNode } from "react";

const KINDS = {
  "+": { className: "diff-line diff-add", label: "added", sign: "+" },
  "-": { className: "diff-line diff-del", label: "removed", sign: "−" },
  " ": { className: "diff-line", label: undefined, sign: "" },
};

/** One line of a diff. It wraps, since a narrow sidebar would cut most lines off. */
export function DiffLine({ op, children }: { op: "+" | "-" | " "; children: ReactNode }) {
  const { className, label, sign } = KINDS[op];
  return (
    <div className={className}>
      <span {...(label && { role: "img", "aria-label": label })}>{sign}</span>
      <span className="grow">{children}</span>
    </div>
  );
}
