import * as vscode from "vscode";
import { type ChatEvent, type ChatLimit, type ChatState, startsTurn, type HostMessage, type WebviewMessage } from "@agent-coordinator/core";
import { type ChatHooks, ChatService, type AgentAdapter, type Finished, type Workspace } from "@agent-coordinator/core/node";

type ChatMessage = Extract<
  WebviewMessage,
  { type: "loadChat" | "askCoordinator" | "stopCoordinator" | "restartCoordinator" | "undoMemory" | "takeSuggestion" | "dismissSuggestion" | "resumeCoordinator" | "setCoordinatorResume" }
>;

/** What the coordinator needs from the rest of the extension. */
export interface CoordinatorHost extends Pick<ChatHooks, "startThread" | "messageThread" | "settings" | "changesOf" | "held" | "failed" | "log"> {
  agent: AgentAdapter;
  /** This window's id in leases. */
  window: string;
  post(message: HostMessage): void;
  /** Something in the state the views show may have changed. */
  stateChanged(): void;
  /**
   * The coordinator has answered in this window, or never will. `unasked`: finished threads made
   * it speak, not the user. Not called when the user stopped it.
   */
  answered(failed: boolean, unasked: boolean): void;
  /** A turn began or got something done, here or in another window. */
  turn(did: "began" | "worked", at: string): void;
  /** The plan has run out, in this window (`here`) or another. */
  planRanOut(limit: ChatLimit, here: boolean): void;
}

/** How often to look at the log while another window's coordinator answers, besides watching it. */
const ELSEWHERE_POLL_MS = 5000;
/** How often the views hear about a streaming answer, as for a thread's (see LiveStream). */
const BEAT_MS = 50;

/** What the user has seen is for the icon's number, and news waits to be told. The views have nothing to show for either. */
const shown = (events: readonly ChatEvent[]): ChatEvent[] => events.filter((e) => e.type !== "seen" && e.type !== "news");

/** Connects the coordinator chat to the views, and keeps it in step with other windows on the project. */
export class Coordinator implements vscode.Disposable {
  private chat: ChatService | null = null;
  /** The project the chat belongs to: its store, and the checkout its agent reads. */
  private key: string | null = null;
  private watcher: vscode.FileSystemWatcher | undefined;
  private timer: NodeJS.Timeout | undefined;
  private readonly focus: vscode.Disposable;
  /** What this window's coordinator is answering: the user, or the news of finished threads. */
  private answering: "user" | "news" | null = null;
  /** Text that streamed in since the views last heard of it. ChatService keeps the whole of it. */
  private readonly unsent = new Map<string, string>();
  private beat: NodeJS.Timeout | undefined;
  /** What was in the log when the project was opened has been read. */
  private following = false;

  constructor(private readonly host: CoordinatorHost) {
    this.focus = vscode.window.onDidChangeWindowState((e) => {
      if (e.focused) this.scheduleSync(0);
    });
  }

  /** Follows the open project. An answer under way goes on when the same project is opened again. */
  async open(ws: Workspace | null, cwd: string): Promise<void> {
    const key = ws && JSON.stringify([ws.store.root, cwd]);
    if (ws && this.chat && key === this.key) {
      this.chat.use(ws);
      return this.recall();
    }
    await this.close("The coordinator was stopped when the project was reloaded.");
    if (!ws) return;
    const { host } = this;
    this.key = key;
    this.chat = new ChatService(ws, {
      cwd,
      agent: host.agent,
      window: host.window,
      hooks: {
        startThread: host.startThread,
        messageThread: host.messageThread,
        settings: host.settings,
        changesOf: host.changesOf,
        held: () => host.held?.() ?? false,
        failed: host.failed,
        log: host.log,
        changed: (events) => {
          // The finished message takes the place of what streamed.
          for (const e of events) if (e.type === "agent-message") this.unsent.delete(e.payload.itemId);
          const news = shown(events);
          if (news.length) host.post({ type: "appendChat", events: news });
          host.stateChanged();
          const { running, elsewhere } = this.state();
          const here = running && !elsewhere;
          // The end of the log, as earlier ones in it may be long over.
          const limit = this.chat?.limit();
          for (const e of events) {
            if (this.following) this.noteTurn(e);
            if (e.type === "user-message") this.answering = here ? "user" : null;
            else if (e.type === "threads-finished") this.answering = here ? "news" : null;
            else if (e.type === "resumed") this.answering = !here ? null : this.chat?.about() === "threads-finished" ? "news" : "user";
            // It went on by itself, so there is nothing to come back for yet.
            else if (e.type === "suggestion-done" && e.payload.by === "coordinator" && this.answering === "news") this.answering = null;
            else if (e.type === "turn-complete") {
              if (this.following && limit?.at === e.ts) host.planRanOut(limit, this.answering !== null);
              else if (this.answering && e.payload.status !== "interrupted") host.answered(e.payload.status === "failed", this.answering === "news");
              this.answering = null;
            }
          }
        },
        replaced: (events) => {
          this.unsent.clear();
          host.post({ type: "chat", events: shown(events) });
          host.stateChanged();
        },
        delta: (itemId, text) => {
          this.unsent.set(itemId, (this.unsent.get(itemId) ?? "") + text);
          if (!this.beat) this.flush();
        },
        activity: (text) => host.post({ type: "chatActivity", text }),
        state: () => host.stateChanged(),
      },
    });
    const pattern = new vscode.RelativePattern(vscode.Uri.file(ws.store.root), "chat.jsonl");
    this.watcher = vscode.workspace.createFileSystemWatcher(pattern);
    for (const event of [this.watcher.onDidChange, this.watcher.onDidCreate, this.watcher.onDidDelete]) {
      event(() => this.scheduleSync(200));
    }
    await this.sync();
    this.following = true;
    this.recall();
  }

  /** Tells what the log says of the plan, for tasks that were opened after it was read. */
  private recall(): void {
    for (const e of this.chat?.history() ?? []) this.noteTurn(e);
    const limit = this.chat?.limit();
    // Without a time, the next turn shows whether there is more by now.
    if (limit?.until) this.host.planRanOut(limit, false);
  }

  private noteTurn(e: ChatEvent): void {
    if (startsTurn(e)) this.host.turn("began", e.ts);
    else if (e.type === "agent-message") this.host.turn("worked", e.ts);
  }

  state(): ChatState {
    return this.chat?.state() ?? { running: false, elsewhere: false };
  }

  /** The answers the user has not seen in any window (see `unseenAnswers`). */
  unseen(): string[][] {
    return this.chat?.unseen() ?? [];
  }

  /** The user has the conversation in front of them. */
  async seen(): Promise<void> {
    try {
      await this.chat?.seen();
    } catch (err) {
      this.host.log(`could not note that the coordinator chat was seen: ${String(err)}`);
    }
  }

  /** Sends the first words at once, and what follows in beats for as long as there is more. */
  private flush(): void {
    this.beat = this.unsent.size ? setTimeout(() => this.flush(), BEAT_MS) : undefined;
    for (const [itemId, text] of this.unsent) this.host.post({ type: "chatDelta", itemId, text });
    this.unsent.clear();
  }

  /** Goes on after the plan's limit, as far as it is time for that. */
  async goOn(): Promise<void> {
    await this.chat?.goOn("app");
  }

  /** The plan's limit stopped the last turn, or news of threads waits for more. */
  waitsForPlan(): boolean {
    return !!this.chat && (this.chat.limit()?.resumesAt != null || this.chat.hasNews());
  }

  /** A thread that the coordinator had put to work is done. */
  async report(thread: Finished): Promise<void> {
    await this.chat?.report(thread);
  }

  handle(msg: ChatMessage): Promise<void> | void {
    if (!this.chat) throw new Error("No project is open.");
    switch (msg.type) {
      case "loadChat":
        return this.chat.show();
      case "askCoordinator":
        return this.chat.ask(msg.text);
      case "stopCoordinator":
        return this.chat.stop();
      case "resumeCoordinator":
        return this.chat.goOn("user");
      case "setCoordinatorResume":
        return this.chat.setAutoResume(msg.on);
      case "restartCoordinator":
        return this.chat.restart();
      case "undoMemory":
        return this.chat.undoMemory(msg.id);
      case "takeSuggestion":
        return this.chat.take(msg.id);
      case "dismissSuggestion":
        return this.chat.dismiss(msg.id);
    }
  }

  /** Ends the agent's process, and says why in the chat when it was answering. */
  async close(reason: string): Promise<void> {
    this.watcher?.dispose();
    clearTimeout(this.timer);
    clearTimeout(this.beat);
    this.beat = undefined;
    this.unsent.clear();
    const { chat } = this;
    this.chat = null;
    this.key = null;
    this.following = false;
    await chat?.dispose(reason);
  }

  dispose(): void {
    this.focus.dispose();
    void this.close("VS Code closed before the answer was finished.");
  }

  private scheduleSync(delay: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.sync(), delay);
  }

  private async sync(): Promise<void> {
    const { chat } = this;
    if (!chat) return;
    try {
      await chat.sync();
    } catch (err) {
      this.host.log(`could not read the coordinator chat: ${String(err)}`);
    }
    // Watching the file misses some changes (network drives) and never tells of a window that died.
    if (chat === this.chat && chat.state().elsewhere) this.scheduleSync(ELSEWHERE_POLL_MS);
  }
}
