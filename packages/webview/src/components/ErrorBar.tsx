import { useStore } from "../store";
import { Icon } from "./Icon";

/** The last error from the host. It takes its own room, so it never covers the box or button it is about. */
export function ErrorBar() {
  const error = useStore((s) => s.error);
  const dismiss = useStore((s) => s.dismissError);
  if (!error) return null;
  return (
    <div className="error-bar" role="alert">
      <span className="grow">{error}</span>
      <button type="button" className="icon-btn" aria-label="Dismiss" onClick={dismiss}>
        <Icon name="close" size={12} />
      </button>
    </div>
  );
}
