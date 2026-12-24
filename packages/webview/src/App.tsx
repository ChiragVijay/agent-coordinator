import { Component, type ReactNode, useEffect, useRef } from "react";
import { ErrorBar } from "./components/ErrorBar";
import { Icon, type IconName } from "./components/Icon";
import type { Screen } from "./screen";
import { useStore } from "./store";
import { ChatView } from "./views/ChatView";
import { CleanupView } from "./views/CleanupView";
import { MemoryPage } from "./views/MemoryPage";
import { NewThread } from "./views/NewThread";
import { ReviewView } from "./views/ReviewView";
import { ThreadList } from "./views/ThreadList";
import { ThreadView } from "./views/ThreadView";

const TABS: { at: "chat" | "threads" | "memory"; label: string; icon: IconName; also?: Screen["at"][] }[] = [
  { at: "chat", label: "Chat", icon: "chat" },
  { at: "threads", label: "Threads", icon: "list", also: ["new-thread", "cleanup"] },
  { at: "memory", label: "Memory", icon: "book" },
];

export function App() {
  const ready = useStore((s) => s.app !== null);
  const screen = useStore((s) => s.screen);
  const busy = useStore((s) => s.busy);
  const go = useStore((s) => s.go);
  const main = useRef<HTMLElement>(null);
  const inThread = screen.at === "thread" || screen.at === "review";
  const key = "id" in screen ? `${screen.at} ${screen.id}` : screen.at;

  // The control that opened this screen is often gone with the last one, and the keyboard with
  // it. Go to where the new screen starts, unless the user is somewhere else already.
  useEffect(() => {
    const active = document.activeElement;
    const free = !active || active === document.body || active === main.current;
    if (!ready || !free || !document.hasFocus()) return;
    (main.current?.querySelector<HTMLElement>("[data-autofocus]") ?? main.current)?.focus();
  }, [key, ready]);

  return (
    <div className="ac">
      {busy && (
        <div className="busy" role="status">
          <span className="sr-only">{busy}</span>
        </div>
      )}
      {!inThread && (
        <nav className="tabs" aria-label="Sections">
          {TABS.map((t) => (
            <button
              key={t.at}
              type="button"
              className="tab"
              aria-current={screen.at === t.at || t.also?.includes(screen.at) ? "page" : undefined}
              onClick={() => go({ at: t.at })}
            >
              <Icon name={t.icon} />
              {t.label}
            </button>
          ))}
        </nav>
      )}
      <main className="page" ref={main} tabIndex={-1}>
        <Boundary key={key}>{ready ? <Page screen={screen} /> : <p className="muted pad">Loading…</p>}</Boundary>
      </main>
      <ErrorBar />
    </div>
  );
}

function Page({ screen }: { screen: Screen }) {
  switch (screen.at) {
    case "chat":
      return <ChatView />;
    case "threads":
      return <ThreadList />;
    case "memory":
      return <MemoryPage show={screen.section} />;
    case "new-thread":
      return <NewThread />;
    case "cleanup":
      return <CleanupView />;
    case "thread":
      return <ThreadView screen={screen} />;
    case "review":
      return <ReviewView screen={screen} />;
  }
}

/** A bug on one screen shows a message there instead of blanking the whole sidebar. */
class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <section className="empty">
        <h1>This page ran into a problem</h1>
        <p className="muted">Your threads and memory are safe.</p>
        <div className="row">
          <button type="button" className="btn" onClick={() => this.setState({ failed: false })}>
            Try again
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => {
              this.setState({ failed: false });
              useStore.getState().go({ at: "threads" });
            }}
          >
            Go to threads
          </button>
        </div>
      </section>
    );
  }
}
