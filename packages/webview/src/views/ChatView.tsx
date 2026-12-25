import { memo, useEffect, useRef, useState } from "react";
import { ACTIONS_FENCE, type ChatEvent, type MemoryChange, splitReply, type Suggestion } from "@agent-coordinator/core";
import { Clamp, UserMessage } from "../components/Clamp";
import { Composer, focusComposer } from "../components/Composer";
import { ContextRing } from "../components/ContextRing";
import { Follow } from "../components/Follow";
import { listed } from "../components/format";
import { Icon } from "../components/Icon";
import { Markdown } from "../components/Markdown";
import { ModelPicker } from "../components/ModelPicker";
import { Activity, AgentNotice, Announce, CommitFirst, noCommit, NoRepo, Problem } from "../components/notices";
import { ThreadRow } from "../components/ThreadRow";
import { needsYou, type Now, useNow } from "../components/threads";
import { usePending } from "../components/usePending";
import { send } from "../host";
import { CHAT_BOX, useStore } from "../store";

type Ev<T extends ChatEvent["type"]> = Extract<ChatEvent, { type: T }>;
type Done = Ev<"suggestion-done">["payload"];

const ask = (text: string) => ({ type: "askCoordinator", text }) as const;

const usageOf = (events: readonly ChatEvent[]) => events.filter((e) => e.type === "usage").at(-1)?.payload.usage ?? null;

/** The home screen: a conversation with the coordinator, which reads and suggests but changes nothing itself. */
export function ChatView() {
  const now = useNow();
  const { app } = now;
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
  const canStart = !noCommit(app);

  return (
    <div className="screen">
      <NeedsYou now={now} />
      <Follow label="Conversation with the coordinator">
        {!empty && (
          <div className="rows">
            <Conversation events={events} canAct={!notReady} canStart={canStart} busy={running || elsewhere} />
          </div>
        )}
        {empty && loaded && !running && <Greeting now={now} blocked={!!notReady || elsewhere} />}
        <Streaming running={running} elsewhere={elsewhere} />
      </Follow>
      <footer className="foot">
        {notReady && <AgentNotice agent={notReady} />}
        {!canStart && offersThread(events) && <CommitFirst />}
        <Composer
          box={CHAT_BOX}
          who="the coordinator"
          placeholder={empty ? "Message the coordinator" : "Reply"}
          message={ask}
          working={running}
          onStop={elsewhere ? undefined : () => send({ type: "stopCoordinator" })}
          blocked={!!notReady || elsewhere}
        >
          <ContextRing usage={usageOf(events)} who="the coordinator" fresh="New chat starts fresh, and keeps the memory." />
          <ModelPicker
            catalog={codex?.models}
            value={app.models.coordinator}
            onChange={(model) => send({ type: "setCoordinatorModel", model })}
          />
        </Composer>
      </footer>
    </div>
  );
}

/** Threads waiting for the user, so the home screen answers "is anything stuck on me?". */
function NeedsYou({ now }: { now: Now }) {
  const go = useStore((s) => s.go);
  const all = needsYou(now);
  if (!all.length) return null;
  const shown = all.length > 3 ? all.slice(0, 2) : all;
  return (
    <section className="needs-you" aria-label="Needs you">
      {shown.map(({ thread, want }) => (
        <ThreadRow
          key={thread.id}
          thread={thread}
          want={want}
          to={{ at: want === "Ready to review" || want === "Merge failed" ? "review" : "thread", id: thread.id, from: "chat" }}
        />
      ))}
      {all.length > shown.length && (
        <button type="button" className="line-btn" onClick={() => go({ at: "threads" })}>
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

function Greeting({ now, blocked }: { now: Now; blocked: boolean }) {
  const { app } = now;
  const sending = useStore((s) => s.sending[CHAT_BOX] !== undefined);
  const [returning, goBack] = usePending();
  return (
    <div className="greeting">
      <h1 className="title">Ask about {app.project?.name ?? "this project"}, or say what you want done</h1>
      <p className="muted">The coordinator knows the code, the memory and every thread. It suggests work, and you decide what starts.</p>
      <ul className="cards">
        {starters(now).map((text) => (
          <li key={text}>
            <button type="button" className="starter" disabled={blocked || sending} onClick={() => askAgain(text)}>
              {text}
            </button>
          </li>
        ))}
      </ul>
      {app.chat.previous && (
        <button
          type="button"
          className="line-btn"
          disabled={returning || sending}
          onClick={() => {
            goBack();
            send({ type: "previousChat" });
            focusComposer();
          }}
        >
          <Icon name="back" />
          Back to the previous chat
        </button>
      )}
    </div>
  );
}

/** Things worth asking at this point in the project. */
function starters(now: Now): string[] {
  const { app } = now;
  const goals = app.memory.sections.find((s) => /^goals$/i.test(s.heading))?.body.trim();
  const goalsPrompt = goals ? "What is left to reach our goals?" : "Help me write down this project's goals";
  if (!app.threads.some((t) => t.status !== "archived")) {
    return ["What does this project do?", "Suggest three good first tasks", goalsPrompt];
  }
  const ready = needsYou(now).find((n) => n.want === "Ready to review");
  return ["Where do things stand?", ready ? `Is “${ready.thread.name}” ready to merge?` : "What should I start next?", goalsPrompt];
}

/** What became of the suggestions that were answered, by suggestion. */
function answers(events: readonly ChatEvent[]): Map<string, Done> {
  return new Map(events.flatMap((e) => (e.type === "suggestion-done" ? [[e.payload.suggestionId, e.payload]] : [])));
}

/** There is a thread to start among the suggestions that wait for an answer. */
function offersThread(events: readonly ChatEvent[]): boolean {
  const done = answers(events);
  return events.some((e) => e.type === "agent-message" && e.payload.suggestions.some((s) => s.type === "start-thread" && !done.has(s.id)));
}

/** Everything stored so far. Streamed text is separate, so a token never re-renders this. */
const Conversation = memo(function Conversation({
  events,
  canAct,
  canStart,
  busy,
}: {
  events: readonly ChatEvent[];
  canAct: boolean;
  canStart: boolean;
  busy: boolean;
}) {
  const done = answers(events);
  return events.map((e, i) => {
    switch (e.type) {
      case "user-message":
        return <UserMessage key={i} text={e.payload.text} />;
      case "agent-message":
        return (
          <div key={i} className="reply">
            {e.payload.text && <Markdown text={e.payload.text} />}
            <MemoryLine changes={e.payload.memory} />
            <ul className="cards">
              {e.payload.suggestions.map((s) => (
                <SuggestionCard key={s.id} suggestion={s} done={done.get(s.id)} canAct={canAct && (canStart || s.type !== "start-thread")} />
              ))}
              {e.payload.memory.map((c) => !c.applied && <MemorySuggestion key={c.heading} heading={c.heading} />)}
            </ul>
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
  const again = (text: string) =>
    retry !== null && (
      <div className="row">
        <button type="button" className="btn btn-secondary" onClick={() => askAgain(retry)}>
          {text}
        </button>
      </div>
    );
  if (e.payload.status === "failed") {
    return (
      <Problem title="The coordinator could not answer.">
        {e.payload.error && <p>{e.payload.error}</p>}
        {again("Try again")}
      </Problem>
    );
  }
  return (
    <div className="reply">
      <p className="event">Stopped. {e.payload.error}</p>
      {again("Ask again")}
    </div>
  );
}

/** What the coordinator wrote down by itself. What it would like to change in the user's own words is a suggestion. */
function MemoryLine({ changes }: { changes: readonly MemoryChange[] }) {
  const go = useStore((s) => s.go);
  const headings = changes.filter((c) => c.applied).map((c) => c.heading);
  const [first] = headings;
  if (!first) return null;
  return (
    <button type="button" className="line-btn" onClick={() => go({ at: "memory", section: first })}>
      <Icon name="book" />
      Updated {listed(headings)} in memory
    </button>
  );
}

/** A change to a section the user wrote, for as long as it waits for an answer on the memory page. */
function MemorySuggestion({ heading }: { heading: string }) {
  const go = useStore((s) => s.go);
  const waiting = useStore((s) => s.app?.memory.proposals.some((p) => p.heading === heading) ?? false);
  if (!waiting) return null;
  return (
    <li className="card">
      <strong>Change {heading} in memory</strong>
      <div className="row">
        <button type="button" className="btn btn-secondary" onClick={() => go({ at: "memory", section: heading })}>
          See the change
        </button>
      </div>
    </li>
  );
}

/** Work the coordinator suggests. It becomes a link to the thread once the user has taken it. */
function SuggestionCard({ suggestion: s, done, canAct }: { suggestion: Suggestion; done: Done | undefined; canAct: boolean }) {
  const threadId = done ? done.threadId : s.type === "message-thread" ? s.threadId : null;
  const thread = useStore((st) => st.app?.threads.find((t) => t.id === threadId));
  const [pending, start] = usePending(done);
  const [pressed, setPressed] = useState<"takeSuggestion" | "dismissSuggestion" | null>(null);
  const card = useRef<HTMLLIElement>(null);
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
      <li className={pressed ? "taken arrive" : "taken"} ref={card}>
        {thread ? (
          <ThreadRow
            thread={thread}
            name={newThread ? thread.name : `Sent to ${thread.name}`}
            to={{ at: "thread", id: thread.id, from: "chat" }}
          />
        ) : (
          <p className="muted small pad">This thread is no longer here.</p>
        )}
      </li>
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
    <li className="card suggestion" ref={card}>
      <strong>{newThread ? s.name : `Message ${thread?.name ?? "a thread that is no longer here"}`}</strong>
      <Clamp text={newThread ? s.task : s.text} lines={2}>
        <button type="button" className="btn btn-secondary" disabled={!canAct || pending || !!why} onClick={() => answer("takeSuggestion")}>
          {newThread ? (taking ? "Starting…" : "Start thread") : taking ? "Sending…" : "Send message"}
        </button>
        <button type="button" className="btn btn-quiet" disabled={pending} onClick={() => answer("dismissSuggestion")}>
          Dismiss
        </button>
      </Clamp>
      {why && <p className="muted small">{why}</p>}
    </li>
  );
}

/** Why a message cannot go to a thread right now, or null when it can. */
function whyNot(t: { status: string } | undefined): string | null {
  if (!t) return "It cannot be sent.";
  if (t.status === "archived") return "This thread is archived.";
  return t.status === "idle" ? null : "Wait until it stops working.";
}

/** What a screen reader hears at the end of an answer, or of the wait for one. */
const ENDED = {
  completed: "The coordinator has answered.",
  interrupted: "The coordinator was stopped.",
  failed: "The coordinator could not answer.",
};

/** The reply as it arrives, and what the coordinator is doing. The only part that follows every token. */
function Streaming({ running, elsewhere }: { running: boolean; elsewhere: boolean }) {
  const text = useStore((s) => s.chat.text);
  const activity = useStore((s) => s.chat.activity);
  const last = useStore((s) => s.chat.events.at(-1));
  const replies = Object.entries(text).map(([id, raw]) => ({ id, raw, shown: splitReply(raw).text }));
  // Once the action block starts, the text stands still while the rest is written.
  const suggesting = replies.some((r) => r.raw.includes(ACTIONS_FENCE));
  const doing = activity ?? (suggesting ? "Writing suggestions" : replies.some((r) => r.shown) ? null : "Thinking");
  return (
    <>
      {replies.map((r) => r.shown && <Reply key={r.id} text={r.shown} />)}
      {elsewhere ? <Activity text="Answering in another VS Code window. The reply will show here." /> : running && doing && <Activity text={doing} />}
      <Announce working={running} now="The coordinator is answering." then={last?.type === "turn-complete" ? ENDED[last.payload.status] : ""} />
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
