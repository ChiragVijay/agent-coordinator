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
        <Icon name="close" />
      </button>
    </div>
  );
}

/** What went well on a page that has closed since. It goes with the next page. */
export function NoticeBar() {
  const notice = useStore((s) => s.notice);
  const dismiss = useStore((s) => s.dismissNotice);
  if (!notice) return null;
  return (
    <div className="notice-bar" role="status">
      <Icon name="check" />
      <span className="grow">{notice}</span>
      <button type="button" className="icon-btn" aria-label="Dismiss" onClick={dismiss}>
        <Icon name="close" />
      </button>
    </div>
  );
}
