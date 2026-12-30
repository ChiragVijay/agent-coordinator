import { memo, useEffect, useMemo, useRef, useState } from "react";
import { ACTIONS_FENCE, chatLimit, type ChatEvent, isAsk, lastAsk, type MemoryChange, replyParts, startsTurn, type Suggestion, type Thread } from "@agent-coordinator/core";
import { Clamp, UserMessage } from "../components/Clamp";
import { Composer, focusComposer } from "../components/Composer";
import { ContextRing } from "../components/ContextRing";
import { Follow } from "../components/Follow";
import { Icon } from "../components/Icon";
import { Markdown } from "../components/Markdown";
import { MessageFoot } from "../components/MessageFoot";
import { ModelPicker } from "../components/ModelPicker";
import { Activity, AgentNotice, Announce, CommitFirst, noCommit, NoRepo, OfferSetup, Problem } from "../components/notices";
import { ThreadRow } from "../components/ThreadRow";
import { markOf, needsYou, type Now, useNow, wants } from "../components/threads";
import { Paused, PlanDetails } from "../components/usage";
import { usePending } from "../components/usePending";
import { Worked, Working } from "../components/Working";
import { send } from "../host";
import { CHAT_BOX, useStore } from "../store";
import { PASSING } from "./Timeline";

type Ev<T extends ChatEvent["type"]> = Extract<ChatEvent, { type: T }>;
type Done = Ev<"suggestion-done">["payload"];

const ask = (text: string) => ({ type: "askCoordinator", text }) as const;

/** Null until the first answer, also of a new session, which starts out empty. */
const usageOf = (events: readonly ChatEvent[]) => {
  const e = events.findLast((x) => x.type === "usage" || x.type === "session-started" || x.type === "restarted");
  return e?.type === "usage" ? e.payload.usage : null;
};

/** Home: the one conversation with the coordinator, which puts tasks to work and hears how they end. */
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
  // Tells the host that new answers are seen as they come, for the number on the sidebar's icon.
  useEffect(() => {
    if (!loaded) return;
    send({ type: "showsChat", shows: true });
    return () => send({ type: "showsChat", shows: false });
  }, [loaded]);

  const done = useMemo(() => answers(events), [events]);
  const cards = useMemo(() => cardsOf(events, done), [events, done]);

  if (!app.repo.ok) return <NoRepo app={app} />;
  const codex = app.agents.find((a) => a.agent === "codex");
  const notReady = codex && codex.state !== "ready" ? codex : null;
  const { running, elsewhere } = app.chat;
  const empty = !events.some((e) => e.type === "user-message" || e.type === "agent-message");
  const canStart = !noCommit(app);

  return (
    <div className="screen">
      <NeedsYou now={now} shown={cards.newest} />
      <Follow label="Conversation with the coordinator" page="chat" asked={events.filter((e) => e.type === "user-message").length}>
        {!empty && (
          <div className="rows">
            <Conversation events={events} done={done} cards={cards} canAct={!notReady} canStart={canStart} busy={running || elsewhere} />
          </div>
        )}
        {empty && loaded && !running && <Greeting now={now} blocked={!!notReady || elsewhere} />}
        <Streaming running={running} elsewhere={elsewhere} />
      </Follow>
      <footer className="foot">
        {notReady && <AgentNotice agent={notReady} />}
        {!canStart && offersTask(events, done) && <CommitFirst />}
        {canStart && !notReady && <OfferSetup />}
        <Composer
          box={CHAT_BOX}
          who="the coordinator"
          placeholder="Message the coordinator"
          waits
          message={ask}
          working={running}
          onStop={elsewhere ? undefined : () => send({ type: "stopCoordinator" })}
          blocked={!!notReady || elsewhere}
        >
          <ContextRing usage={usageOf(events)} fresh="Your project memory stays.">{codex?.account === "ChatGPT" && <PlanDetails />}</ContextRing>
          <ModelPicker
            catalog={codex?.models}
            value={app.settings.coordinatorModel}
            onChange={(coordinatorModel) => useStore.getState().saveSettings({ coordinatorModel })}
          />
        </Composer>
      </footer>
    </div>
  );
}

/**
 * Tasks waiting for the user, so Home answers "is anything stuck on me?" in one line, with the
 * rest a click away. One with its card in the newest reply is in sight there already.
 */
function NeedsYou({ now, shown }: { now: Now; shown: ReadonlySet<string> }) {
  const [open, setOpen] = useState(false);
  const all = needsYou(now).filter(({ thread }) => !shown.has(thread.id));
  if (!all.length) return null;
  const more = all.length - 1;
  return (
    <section className="needs-you" aria-label="Needs you">
      {(open ? all : all.slice(0, 1)).map(({ thread, want }, i) => (
        <div key={thread.id} className="needs-row">
          <ThreadRow
            thread={thread}
            want={want}
            to={want === "Ready to review" || want === "Merge failed" ? { at: "review", id: thread.id, from: "chat", direct: true } : { at: "thread", id: thread.id, from: "chat" }}
          />
          {i === 0 && more > 0 && (
            <button type="button" className="tool-btn" aria-expanded={open} aria-label={`${more} more need you`} title={`${more} more need you`} onClick={() => setOpen(!open)}>
              {!open && `+${more}`}
              <Icon name="chevron" />
            </button>
          )}
        </div>
      ))}
    </section>
  );
}

/** A task that is done, as a line that leads to it. */
function Finished({ id, name, status }: Ev<"threads-finished">["payload"]["threads"][number]) {
  const go = useStore((s) => s.go);
  const here = useStore((s) => s.app?.threads.some((t) => t.id === id) ?? false);
  const failed = status === "failed";
  const text = `${name} ${failed ? "stopped with an error" : "finished"}`;
  if (!here) return <p className="event">{text}</p>;
  return (
    <button type="button" className="line-btn" onClick={() => go({ at: "thread", id, from: "chat" })}>
      <Icon name={failed ? "alert" : "check"} />
      {text}
    </button>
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
  return (
    <div className="greeting">
      <h1 className="title">Ask about {app.project?.name ?? "this project"}, or say what you want done</h1>
      <p className="muted">
        The coordinator knows the code, the memory and every task. {app.settings.startTasks ? "It starts the tasks, and you approve every merge." : "It suggests tasks, and you decide what starts."}
      </p>
      <ul className="cards">
        {starters(now).map((text) => (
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

/** There is a task to start among the suggestions that wait for an answer. */
function offersTask(events: readonly ChatEvent[], done: ReadonlyMap<string, Done>): boolean {
  return events.some((e) => e.type === "agent-message" && e.payload.suggestions.some((s) => s.type === "start-thread" && !done.has(s.id)));
}

/** The tasks each reply has a card for besides its suggestions, and the place of every task's last card. */
interface Cards {
  finished: Map<ChatEvent, string[]>;
  last: Map<string, ChatEvent>;
  /** The tasks with their last card in the newest reply, which is in sight where the conversation ends. */
  newest: ReadonlySet<string>;
}

/** A task that finished gets its card under what the coordinator says about it. */
function cardsOf(events: readonly ChatEvent[], done: Map<string, Done>): Cards {
  const cards = { finished: new Map<ChatEvent, string[]>(), last: new Map<string, ChatEvent>() };
  let news: string[] = [];
  let reply: ChatEvent | null = null;
  const close = () => {
    if (reply && news.length) {
      cards.finished.set(reply, news);
      for (const id of news) cards.last.set(id, reply);
    }
    news = [];
    reply = null;
  };
  for (const e of events) {
    if (isAsk(e)) close();
    if (e.type === "threads-finished") news = e.payload.threads.map((t) => t.id);
    if (e.type !== "agent-message") continue;
    reply = e;
    for (const s of e.payload.suggestions) {
      const id = done.get(s.id)?.threadId;
      if (!id) continue;
      cards.last.set(id, e);
      news = news.filter((x) => x !== id);
    }
  }
  close();
  const end = events.findLast((e) => startsTurn(e) || e.type === "agent-message");
  return { ...cards, newest: new Set([...cards.last].flatMap(([id, e]) => (e === end ? [id] : []))) };
}

/**
 * What the coordinator said on the way to an answer ("I'll check the docs first"), which is of
 * no use once the answer is there. The first of a turn stands for all of them.
 */
function passingOf(events: readonly ChatEvent[]): Map<ChatEvent, { texts: string[]; ms: number }> {
  const out = new Map<ChatEvent, { texts: string[]; ms: number }>();
  let asked = "";
  let said: Ev<"agent-message">[] = [];
  for (const e of events) {
    if (startsTurn(e)) {
      asked = e.ts;
      said = [];
    } else if (e.type === "agent-message") said.push(e);
    else if (e.type === "turn-complete" && e.payload.status === "completed") {
      const answer = said.pop();
      const words = said.filter(({ payload: p }) => p.text.length <= PASSING && !p.suggestions.length && !p.memory.length);
      words.forEach((w, i) => out.set(w, { texts: i ? [] : words.map((x) => x.payload.text), ms: Date.parse(answer!.ts) - Date.parse(asked) }));
      said = [];
    }
  }
  return out;
}

/** Everything stored so far. Streamed text is separate, so a token never re-renders this. */
const Conversation = memo(function Conversation({
  events,
  done,
  cards,
  canAct,
  canStart,
  busy,
}: {
  events: readonly ChatEvent[];
  done: Map<string, Done>;
  cards: Cards;
  canAct: boolean;
  canStart: boolean;
  busy: boolean;
}) {
  const undone = new Set(events.flatMap((e) => (e.type === "memory-undone" ? [e.payload.changeId] : [])));
  const passing = passingOf(events);
  // What comes after it, such as the user's choice to wait, does not change where the conversation stands.
  const end = events.findLastIndex((e) => startsTurn(e) || e.type === "turn-complete" || e.type === "restarted");
  return events.map((e, i) => {
    switch (e.type) {
      case "user-message":
        return <UserMessage key={i} text={e.payload.text} ts={e.ts} />;
      case "threads-finished":
        return (
          <div key={i}>
            {e.payload.threads.map((t) => (
              <Finished key={t.id} {...t} />
            ))}
          </div>
        );
      case "resumed":
        return (
          <p key={i} className="event">
            {e.payload.by === "app" ? "The plan has reset, so the coordinator went on" : "You had the coordinator go on"}
          </p>
        );
      case "restarted":
        return (
          <p key={i} className="event">
            The coordinator was restarted
          </p>
        );
      case "agent-message": {
        const said = passing.get(e);
        if (said) {
          return (
            said.texts.length > 0 && (
              <Worked key={i} ms={said.ms}>
                {said.texts.map((text, n) => (
                  <li key={n} className="step-note">
                    <Markdown text={text} />
                  </li>
                ))}
              </Worked>
            )
          );
        }
        return (
          <div key={i} className="said reply">
            {e.payload.text && (
              <>
                <Markdown text={e.payload.text} />
                <MessageFoot text={e.payload.text} ts={e.ts} />
              </>
            )}
            <ul className="cards">
              {e.payload.suggestions.map((s) => (
                <SuggestionCard
                  key={s.id}
                  suggestion={s}
                  done={done.get(s.id)}
                  canAct={canAct && (canStart || s.type !== "start-thread")}
                  last={cards.last.get(done.get(s.id)?.threadId ?? "") === e}
                />
              ))}
              {cards.finished.get(e)?.map((id) => <TaskCard key={id} id={id} last={cards.last.get(id) === e} told />)}
              {e.payload.memory.map((c) => !c.applied && <MemorySuggestion key={c.heading} heading={c.heading} />)}
            </ul>
            {e.payload.memory.map((c) => c.applied && <MemoryLine key={c.heading} change={c} undone={!!c.undo && undone.has(c.undo.id)} />)}
          </div>
        );
      }
      case "turn-complete":
        // Going on after a limit can fail for another reason, and is tried again as well.
        if (i === end && !busy && chatLimit(events, true)) return <ChatPaused key={i} events={events} error={e.payload.error} blocked={!canAct} />;
        if (e.payload.limit) return <p key={i} className="event">Paused: {e.payload.error}</p>;
        return <TurnEnd key={i} event={e} retry={i === events.length - 1 && canAct && !busy ? lastAsked(events) : null} />;
      default:
        return null;
    }
  });
});

/** What the user asked in the last turn. Null when it was about tasks that finished. */
function lastAsked(events: readonly ChatEvent[]): string | null {
  const last = lastAsk(events);
  return last?.type === "user-message" ? last.payload.text : null;
}

/** The plan ran out before the coordinator could answer. */
function ChatPaused({ events, error, blocked }: { events: readonly ChatEvent[]; error: string | null; blocked: boolean }) {
  const auto = useStore((s) => s.app!.settings.autoResume);
  // Looks at the clock again whenever the host's state changes, as it does at the reset.
  useStore((s) => s.app);
  const limit = chatLimit(events, auto);
  if (!limit) return null;
  return (
    <Paused {...limit} blocked={blocked} onResume={() => send({ type: "resumeCoordinator" })} onAuto={(on) => send({ type: "setCoordinatorResume", on })}>
      {!limit.until && error && <p>{error}</p>}
    </Paused>
  );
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

/** What the coordinator wrote down by itself, and the way to take it back. */
function MemoryLine({ change: c, undone }: { change: MemoryChange; undone: boolean }) {
  const go = useStore((s) => s.go);
  const [undoing, undo] = usePending(undone);
  return (
    <div className="mem-line">
      <button type="button" className="line-btn grow" title="Show it in the memory" onClick={() => go({ at: "memory", section: c.heading })}>
        <Icon name="book" />
        <span>{undone ? `Took back the change to ${c.heading}` : whatChanged(c)}</span>
      </button>
      {c.undo && !undone && (
        <button
          type="button"
          className="link small"
          aria-label={`Undo the change to ${c.heading}`}
          disabled={undoing}
          onClick={() => {
            undo();
            send({ type: "undoMemory", id: c.undo!.id });
          }}
        >
          Undo
        </button>
      )}
    </div>
  );
}

/** "Added to Decisions: every write to disk is atomic", or only which section it was when more has changed. */
function whatChanged({ heading, undo }: MemoryChange): string {
  const lines = (text: string | null) => (text ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  const before = lines(undo?.before ?? null);
  const after = lines(undo?.after ?? null);
  const added = after.filter((l) => !before.includes(l));
  if (!added.length || !before.every((l) => after.includes(l))) return `Updated ${heading} in the memory`;
  const first = added[0]!.replace(/^([-*]|\d+\.)\s+/, "").replace(/[*`]+/g, "");
  return added.length > 1 ? `Added ${added.length} lines to ${heading}` : `Added to ${heading}: ${first}`;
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

/** A task as it stands now. The last card of one that waits for a review has the button for that. */
function TaskCard({
  id,
  last,
  told = false,
  ref,
  arrives = false,
}: {
  id: string | null;
  last: boolean;
  /** The line above the reply has said that it finished. */
  told?: boolean;
  ref?: React.Ref<HTMLLIElement>;
  arrives?: boolean;
}) {
  const now = useNow();
  const thread = now.app.threads.find((t) => t.id === id);
  if (told && (!thread || (markOf(now, thread) === "done" && !thread.merged))) return null;
  return (
    <li className={arrives ? "taken arrive" : "taken"} ref={ref}>
      {thread ? <TaskState thread={thread} last={last} /> : <p className="muted small pad">This task is no longer here.</p>}
    </li>
  );
}

function TaskState({ thread: t, last }: { thread: Thread; last: boolean }) {
  const go = useStore((s) => s.go);
  const want = wants(useNow(), t);
  const review = want === "Ready to review" || want === "Merge failed";
  return (
    <>
      <ThreadRow thread={t} card={last || "brief"} to={{ at: "thread", id: t.id, from: "chat" }} />
      {last && review && (
        <div className="row">
          <button type="button" className="btn" onClick={() => go({ at: "review", id: t.id, from: "chat", direct: true })}>
            {want === "Merge failed" ? "See why" : "Review and merge"}
          </button>
        </div>
      )}
    </>
  );
}

/** Work the coordinator wants done. It becomes the task's card once it has started, by itself or by a click. */
function SuggestionCard({ suggestion: s, done, canAct, last }: { suggestion: Suggestion; done: Done | undefined; canAct: boolean; last: boolean }) {
  const threadId = done ? done.threadId : s.type === "message-thread" ? s.threadId : null;
  const thread = useStore((st) => st.app?.threads.find((t) => t.id === threadId));
  const [pending, start] = usePending(done);
  const [pressed, setPressed] = useState<"takeSuggestion" | "dismissSuggestion" | null>(null);
  const card = useRef<HTMLLIElement>(null);
  // The button that was pressed goes away with the answer; the keyboard goes to the task's link.
  useEffect(() => {
    if (!done || !pressed || document.activeElement !== document.body) return;
    const link = card.current?.querySelector("button");
    if (link) link.focus();
    else focusComposer();
  }, [done, pressed]);

  if (done?.outcome === "dismissed") return null;
  if (done) return <TaskCard id={done.threadId} last={last} ref={card} arrives={!!pressed} />;

  const newThread = s.type === "start-thread";
  const why = newThread ? null : whyNot(thread);
  const taking = pending && pressed === "takeSuggestion";
  const answer = (type: "takeSuggestion" | "dismissSuggestion") => {
    setPressed(type);
    start();
    send({ type, id: s.id });
  };
  return (
    <li className="card suggestion" ref={card}>
      <strong>{newThread ? s.name : `Message ${thread?.name ?? "a task that is no longer here"}`}</strong>
      <Clamp text={newThread ? s.task : s.text} lines={2}>
        <button type="button" className="btn btn-secondary" disabled={!canAct || pending || !!why} onClick={() => answer("takeSuggestion")}>
          {newThread ? (taking ? "Starting…" : "Start task") : taking ? "Sending…" : "Send message"}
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
  if (t.status === "archived") return "This task is archived.";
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
  const since = useStore((s) => s.chat.events.findLast(startsTurn)?.ts ?? null);
  const replies = Object.entries(text).map(([id, raw]) => ({ id, raw, shown: replyParts(raw).text }));
  // Once the action block starts, the text stands still while the rest is written.
  const suggesting = replies.some((r) => r.raw.includes(ACTIONS_FENCE));
  const doing = activity ?? (suggesting ? "Writing suggestions" : null);
  return (
    <>
      {replies.map((r) => r.shown && <Reply key={r.id} text={r.shown} />)}
      {elsewhere ? <Activity text="Answering in another VS Code window. The reply will show here." /> : running && <Working since={last?.type === "turn-complete" ? null : since} doing={doing} />}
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
