import { Component, type ReactNode, useEffect, useRef } from "react";
import { ErrorBar } from "./components/ErrorBar";
import { focusComposer } from "./components/Composer";
import { Icon } from "./components/Icon";
import { send } from "./host";
import type { Screen } from "./screen";
import { useStore } from "./store";
import { ChatView } from "./views/ChatView";
import { CleanupView } from "./views/CleanupView";
import { MemoryPage } from "./views/MemoryPage";
import { NewThread } from "./views/NewThread";
import { ReviewView } from "./views/ReviewView";
import { ThreadList } from "./views/ThreadList";
import { ThreadView } from "./views/ThreadView";

const TABS = [
  { at: "chat", label: "Chat" },
  { at: "threads", label: "Threads" },
  { at: "memory", label: "Memory" },
] as const;

export function App() {
  const ready = useStore((s) => s.app !== null);
  const screen = useStore((s) => s.screen);
  const busy = useStore((s) => s.busy);
  const go = useStore((s) => s.go);
  const main = useRef<HTMLElement>(null);
  // Every other page has its own bar, with the way back.
  const isTab = TABS.some((t) => t.at === screen.at);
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
      {isTab && (
        <nav className="tabs" aria-label="Sections">
          {TABS.map((t) => (
            <button key={t.at} type="button" className="tab" aria-current={screen.at === t.at ? "page" : undefined} onClick={() => go({ at: t.at })}>
              {t.label}
            </button>
          ))}
          {screen.at === "chat" && <NewChat />}
          {screen.at === "memory" && <OpenMemoryFile />}
        </nav>
      )}
      <main className="page" ref={main} tabIndex={-1}>
        <Boundary key={key}>{ready ? <Page screen={screen} /> : <p className="muted pad">Loading…</p>}</Boundary>
      </main>
      <ErrorBar />
    </div>
  );
}

/** Starts the conversation over. Only there once there is one, and not in the middle of an answer. */
function NewChat() {
  const ready = useStore((s) => {
    const { chat, repo } = s.app ?? {};
    return !!repo?.ok && !chat?.running && !chat?.elsewhere && s.chat.events.some((e) => e.type === "user-message" || e.type === "agent-message");
  });
  if (!ready) return null;
  const start = () => {
    send({ type: "newChat" });
    focusComposer();
  };
  return (
    <button type="button" className="icon-btn" aria-label="New chat" title="New chat. Memory and threads stay." onClick={start}>
      <Icon name="compose" />
    </button>
  );
}

function OpenMemoryFile() {
  const open = useStore((s) => !!s.app?.project);
  if (!open) return null;
  const label = "Open memory.md in the editor";
  return (
    <button type="button" className="icon-btn" aria-label={label} title={label} onClick={() => send({ type: "openMemoryFile" })}>
      <Icon name="open" />
    </button>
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
      <section className="pad stack">
        <h1 className="title">This page ran into a problem</h1>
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
