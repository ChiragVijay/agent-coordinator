import { Icon, type IconName } from "./components/Icon";
import { useStore, type Tab } from "./store";
import { ChatView } from "./views/ChatView";
import { CleanupView } from "./views/CleanupView";
import { MemoryPage } from "./views/MemoryPage";
import { NewThread } from "./views/NewThread";
import { ReviewView } from "./views/ReviewView";
import { ThreadList } from "./views/ThreadList";
import { ThreadView } from "./views/ThreadView";

const TABS: { id: Tab; label: string; icon: IconName }[] = [
  { id: "chat", label: "Chat", icon: "chat" },
  { id: "threads", label: "Threads", icon: "list" },
  { id: "memory", label: "Memory", icon: "book" },
];

export function App() {
  const app = useStore((s) => s.app);
  const route = useStore((s) => s.route);
  const busy = useStore((s) => s.busy);
  const error = useStore((s) => s.error);
  const go = useStore((s) => s.go);
  const dismissError = useStore((s) => s.dismissError);

  const inThread = route.tab === "threads" && route.threadId !== null;

  return (
    <div className="ac">
      {busy && (
        <div className="busy" role="status">
          <span className="busy-bar" />
          <span className="sr-only">{busy}</span>
        </div>
      )}
      {!inThread && (
        <nav className="tabs" aria-label="Sections">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              className="tab"
              aria-current={route.tab === t.id ? "page" : undefined}
              onClick={() => go({ tab: t.id })}
            >
              <Icon name={t.icon} />
              {t.label}
            </button>
          ))}
        </nav>
      )}
      <main className="page">
        {!app ? (
          <p className="muted pad">Loading…</p>
        ) : route.tab === "chat" ? (
          <ChatView />
        ) : route.tab === "memory" ? (
          <MemoryPage />
        ) : route.newThread ? (
          <NewThread />
        ) : route.cleanup ? (
          <CleanupView />
        ) : route.threadId && route.review ? (
          <ReviewView id={route.threadId} />
        ) : route.threadId ? (
          <ThreadView id={route.threadId} />
        ) : (
          <ThreadList />
        )}
      </main>
      {busy && <div className="toast">{busy}</div>}
      {error && (
        <div className="toast toast-error" role="alert">
          <span>{error}</span>
          <button type="button" className="icon-btn" aria-label="Dismiss" onClick={dismissError}>
            <Icon name="close" size={12} />
          </button>
        </div>
      )}
    </div>
  );
}
