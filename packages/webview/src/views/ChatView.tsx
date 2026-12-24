import { memo, useEffect, useRef, useState } from "react";
import { ACTIONS_FENCE, type AppState, type ChatEvent, type MemoryChange, splitReply, type Suggestion } from "@agent-coordinator/core";
import { Composer, focusComposer } from "../components/Composer";
import { Follow } from "../components/Follow";
import { Icon } from "../components/Icon";
import { Markdown } from "../components/Markdown";
import { Activity, AgentNotice, Announce, NoRepo } from "../components/notices";
import { ThreadRow } from "../components/ThreadRow";
import { needsYou } from "../components/threads";
import { usePending } from "../components/usePending";
import { send } from "../host";
import { CHAT_BOX, useStore } from "../store";

type Ev<T extends ChatEvent["type"]> = Extract<ChatEvent, { type: T }>;
type Done = Ev<"suggestion-done">["payload"];

const ask = (text: string) => ({ type: "askCoordinator", text }) as const;

/** The home screen: a conversation with the coordinator, which reads and suggests but changes nothing itself. */
export function ChatView() {
  const app = useStore((s) => s.app)!;
  const loaded = useStore((s) => s.chat.loaded);
  const events = useStore((s) => s.chat.events);
  const loadChat = useStore((s) => s.loadChat);
  const project = app.project?.root;
  useEffect(() => {
    if (project && !loaded) loadChat();
  }, [project, loaded, loadChat]);

  if (!app.repo.ok) return <NoRepo app={app} />;
  const codex = app.agents.find((a) => a.agent === "codex");
  const notReady = codex && codex.state !== "ready" ? codex : null;
  const { running, elsewhere } = app.chat;
  const empty = !events.some((e) => e.type === "user-message" || e.type === "agent-message");

  return (
    <div className="screen">
      <NeedsYou app={app} />
      <Follow label="Conversation with the coordinator">
        {!empty && (
          <div className="rows">
            <Conversation events={events} canAct={!notReady} busy={running || elsewhere} />
          </div>
        )}
        {empty && loaded && !running && <Greeting app={app} blocked={!!notReady || elsewhere} />}
        <Streaming running={running} elsewhere={elsewhere} />
      </Follow>
      <footer className="foot">
        {notReady && <AgentNotice agent={notReady} />}
        <Composer
          box={CHAT_BOX}
          who="the coordinator"
          placeholder={empty ? "Ask, or say what you want done" : "Reply"}
          message={ask}
          working={running}
          onStop={elsewhere ? undefined : () => send({ type: "stopCoordinator" })}
          blocked={!!notReady || elsewhere}
        >
          {!empty && !running && !elsewhere && (
            <button type="button" className="link quiet" title="Memory and threads stay" onClick={() => send({ type: "newChat" })}>
              New chat
            </button>
          )}
        </Composer>
      </footer>
    </div>
  );
}

/** Threads waiting for the user, so the home screen answers "is anything stuck on me?". */
function NeedsYou({ app }: { app: AppState }) {
  const go = useStore((s) => s.go);
  const { approve, review } = needsYou(app);
  const all = [...approve, ...review];
  if (!all.length) return null;
  const shown = all.length > 3 ? all.slice(0, 2) : all;
  return (
    <section className="needs-you" aria-label="Needs you">
      {shown.map((t) => (
        <ThreadRow key={t.id} thread={t} compact to={{ at: approve.includes(t) ? "thread" : "review", id: t.id, from: "chat" }} />
      ))}
      {all.length > shown.length && (
        <button type="button" className="link" onClick={() => go({ at: "threads" })}>
          {all.length - shown.length} more need you
        </button>
      )}
    </section>
  );
}

/** Asks something that was not typed: a starter, or the last message again. What is typed stays. */
function askAgain(text: string): void {
  useStore.getState().submit(CHAT_BOX, text, ask(text));
  focusComposer();
}

function Greeting({ app, blocked }: { app: AppState; blocked: boolean }) {
  const sending = useStore((s) => s.sending[CHAT_BOX] !== undefined);
  return (
    <div className="greeting">
      <h1>Ask about {app.project?.name ?? "this project"}, or say what you want done.</h1>
      <ul>
        {starters(app).map((text) => (
          <li key={text}>
            <button type="button" className="starter" disabled={blocked || sending} onClick={() => askAgain(text)}>
              {text}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Things worth asking at this point in the project. */
function starters(app: AppState): string[] {
  const goals = app.memory.sections.find((s) => /^goals$/i.test(s.heading))?.body.trim();
  const goalsPrompt = goals ? "What is left to reach our goals?" : "Help me write down this project's goals";
  if (!app.threads.some((t) => t.status !== "archived")) {
    return ["What does this project do?", "Suggest three good first tasks", goalsPrompt];
  }
  const ready = needsYou(app).review[0];
  return ["Where do things stand?", ready ? `Is “${ready.name}” ready to merge?` : "What should I start next?", goalsPrompt];
}

/** Everything stored so far. Streamed text is separate, so a token never re-renders this. */
const Conversation = memo(function Conversation({ events, canAct, busy }: { events: readonly ChatEvent[]; canAct: boolean; busy: boolean }) {
  const done = new Map<string, Done>();
  for (const e of events) if (e.type === "suggestion-done") done.set(e.payload.suggestionId, e.payload);
  return events.map((e, i) => {
    switch (e.type) {
      case "user-message":
        return (
          <div key={i} className="msg msg-user">
            {e.payload.text}
          </div>
        );
      case "agent-message":
        return (
          <div key={i} className="reply">
            {e.payload.text && <Markdown text={e.payload.text} />}
            {e.payload.memory.length > 0 && <MemoryLine changes={e.payload.memory} />}
            {e.payload.suggestions.map((s) => (
              <SuggestionCard key={s.id} suggestion={s} done={done.get(s.id)} canAct={canAct} />
            ))}
          </div>
        );
      case "turn-complete":
        return <TurnEnd key={i} event={e} retry={i === events.length - 1 && canAct && !busy ? lastAsked(events) : null} />;
      default:
        return null;
    }
  });
});

function lastAsked(events: readonly ChatEvent[]): string | null {
  const last = events.findLast((e) => e.type === "user-message");
  return last?.type === "user-message" ? last.payload.text : null;
}

/** Nothing for a turn that went well: the reply says it all. */
function TurnEnd({ event: e, retry }: { event: Ev<"turn-complete">; retry: string | null }) {
  if (e.payload.status === "completed") return null;
  const failed = e.payload.status === "failed";
  return (
    <div className={failed ? "turn-end failed" : "turn-end"}>
      <span>
        {failed ? "The coordinator could not answer." : "Stopped."} {e.payload.error}
      </span>
      {retry !== null && (
        <button type="button" className="link" onClick={() => askAgain(retry)}>
          {failed ? "Try again" : "Ask again"}
        </button>
      )}
    </div>
  );
}

function MemoryLine({ changes }: { changes: readonly MemoryChange[] }) {
  const go = useStore((s) => s.go);
  const names = (applied: boolean) => changes.filter((c) => c.applied === applied).map((c) => c.heading).join(", ");
  const [updated, suggested] = [names(true), names(false)];
  const first = changes.find((c) => !c.applied) ?? changes[0];
  return (
    <button type="button" className="memory-line" onClick={() => go({ at: "memory", ...(first && { section: first.heading }) })}>
      <Icon name="book" size={12} />
      <span>
        {updated && `Updated memory: ${updated}. `}
        {suggested && `Suggests a memory change: ${suggested}.`}
      </span>
    </button>
  );
}

/** Work the coordinator suggests. It becomes a link to the thread once the user has taken it. */
function SuggestionCard({ suggestion: s, done, canAct }: { suggestion: Suggestion; done: Done | undefined; canAct: boolean }) {
  const threadId = done ? done.threadId : s.type === "message-thread" ? s.threadId : null;
  const thread = useStore((st) => st.app?.threads.find((t) => t.id === threadId));
  const [pending, start] = usePending(done);
  const [pressed, setPressed] = useState<"takeSuggestion" | "dismissSuggestion" | null>(null);
  const card = useRef<HTMLElement>(null);
  // The button that was pressed goes away with the answer; the keyboard goes to the thread's link.
  useEffect(() => {
    if (!done || !pressed || document.activeElement !== document.body) return;
    const link = card.current?.querySelector("button");
    if (link) link.focus();
    else focusComposer();
  }, [done, pressed]);

  if (done?.outcome === "dismissed") return null;
  const newThread = s.type === "start-thread";
  if (done) {
    return (
      <section className="suggestion taken" ref={card} aria-label={newThread ? "Thread started" : "Message sent"}>
        {!newThread && <span className="muted small">Message sent to</span>}
        {thread ? (
          <ThreadRow thread={thread} to={{ at: "thread", id: thread.id, from: "chat" }} />
        ) : (
          <span className="muted small">a thread that is no longer here</span>
        )}
      </section>
    );
  }

  const why = newThread ? null : whyNot(thread);
  const taking = pending && pressed === "takeSuggestion";
  const answer = (type: "takeSuggestion" | "dismissSuggestion") => {
    setPressed(type);
    start();
    send({ type, id: s.id });
  };
  return (
    <section
      className="suggestion"
      ref={card}
      aria-label={newThread ? `Suggested thread: ${s.name}` : `Suggested message to ${thread?.name ?? "a thread"}`}
    >
      <div className="suggestion-head">
        <span className="muted small">{newThread ? "New thread" : "Message to"}</span>
        <strong>{newThread ? s.name : (thread?.name ?? "a thread that is no longer here")}</strong>
      </div>
      <Clamp text={newThread ? s.task : s.text} />
      <div className="row">
        <button type="button" className="btn" disabled={!canAct || pending || !!why} onClick={() => answer("takeSuggestion")}>
          {newThread ? (taking ? "Starting…" : "Start thread") : taking ? "Sending…" : "Send message"}
        </button>
        <button type="button" className="btn btn-ghost" disabled={pending} onClick={() => answer("dismissSuggestion")}>
          Dismiss
        </button>
        {why && <span className="muted small">{why}</span>}
      </div>
    </section>
  );
}

/** Why a message cannot go to a thread right now, or null when it can. */
function whyNot(t: { status: string } | undefined): string | null {
  if (!t) return "It cannot be sent.";
  if (t.status === "archived") return "This thread is archived.";
  return t.status === "idle" ? null : "Wait until it stops working.";
}

/** Text that can be long: a few lines, and all of it on request, since it is what an agent will be told. */
function Clamp({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 160 || text.split("\n").length > 3;
  return (
    <div>
      <p className={long && !open ? "task clamped" : "task"}>{text}</p>
      {long && (
        <button type="button" className="link" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Show less" : "Show all"}
        </button>
      )}
    </div>
  );
}

/** The reply as it arrives, and what the coordinator is doing. The only part that follows every token. */
function Streaming({ running, elsewhere }: { running: boolean; elsewhere: boolean }) {
  const text = useStore((s) => s.chat.text);
  const activity = useStore((s) => s.chat.activity);
  const replies = Object.entries(text).map(([id, raw]) => ({ id, raw, shown: splitReply(raw).text }));
  // Once the action block starts, the text stands still while the rest is written.
  const suggesting = replies.some((r) => r.raw.includes(ACTIONS_FENCE));
  const doing = activity ?? (suggesting ? "Writing suggestions" : replies.some((r) => r.shown) ? null : "Thinking");
  return (
    <>
      {replies.map((r) => r.shown && <Reply key={r.id} text={r.shown} />)}
      {elsewhere ? <Activity text="Answering in another VS Code window. The reply will show here." /> : running && doing && <Activity text={doing} />}
      <Announce working={running} now="The coordinator is answering." then="The coordinator has answered." />
    </>
  );
}

function Reply({ text }: { text: string }) {
  return (
    <div className="reply streaming">
      <Markdown text={text} />
    </div>
  );
}
