import * as vscode from "vscode";
import type { ChatState, HostMessage, WebviewMessage } from "@agent-coordinator/core";
import { type ChatHooks, ChatService, type AgentAdapter, type Workspace } from "@agent-coordinator/core/node";

type ChatMessage = Extract<
  WebviewMessage,
  { type: "loadChat" | "askCoordinator" | "stopCoordinator" | "newChat" | "previousChat" | "takeSuggestion" | "dismissSuggestion" }
>;

/** What the coordinator needs from the rest of the extension. */
export interface CoordinatorHost extends Pick<ChatHooks, "createThread" | "messageThread" | "changesOf" | "failed" | "log"> {
  agent: AgentAdapter;
  /** This window's id in leases. */
  window: string;
  post(message: HostMessage): void;
  /** Something in the state the views show may have changed. */
  stateChanged(): void;
  /** A question asked in this window has its answer, or never will. Not called when the user stopped it. */
  answered(failed: boolean): void;
}

/** How often to look at the log while another window's coordinator answers, besides watching it. */
const ELSEWHERE_POLL_MS = 5000;
/** How often the views hear about a streaming answer, as for a thread's (see LiveStream). */
const BEAT_MS = 50;

/** Connects the coordinator chat to the views, and keeps it in step with other windows on the project. */
export class Coordinator implements vscode.Disposable {
  private chat: ChatService | null = null;
  /** The project the chat belongs to: its store, and the checkout its agent reads. */
  private key: string | null = null;
  private watcher: vscode.FileSystemWatcher | undefined;
  private timer: NodeJS.Timeout | undefined;
  private readonly focus: vscode.Disposable;
  /** A question asked in this window is being answered. */
  private asked = false;
  /** Text that streamed in since the views last heard of it. ChatService keeps the whole of it. */
  private readonly unsent = new Map<string, string>();
  private beat: NodeJS.Timeout | undefined;

  constructor(private readonly host: CoordinatorHost) {
    this.focus = vscode.window.onDidChangeWindowState((e) => {
      if (e.focused) this.scheduleSync(0);
    });
  }

  /** Follows the open project. An answer under way goes on when the same project is opened again. */
  async open(ws: Workspace | null, cwd: string): Promise<void> {
    const key = ws && JSON.stringify([ws.store.root, cwd]);
    if (ws && this.chat && key === this.key) return this.chat.use(ws);
    await this.close("The coordinator was stopped when the project was reloaded.");
    if (!ws) return;
    const { host } = this;
    this.key = key;
    this.chat = new ChatService(ws, {
      cwd,
      agent: host.agent,
      window: host.window,
      hooks: {
        createThread: host.createThread,
        messageThread: host.messageThread,
        changesOf: host.changesOf,
        failed: host.failed,
        log: host.log,
        changed: (events) => {
          // The finished message takes the place of what streamed.
          for (const e of events) if (e.type === "agent-message") this.unsent.delete(e.payload.itemId);
          host.post({ type: "appendChat", events: [...events] });
          host.stateChanged();
          const ended = events.find((e) => e.type === "turn-complete");
          if (!ended || !this.asked) return;
          this.asked = false;
          if (ended.payload.status !== "interrupted") host.answered(ended.payload.status === "failed");
        },
        replaced: (events) => {
          this.unsent.clear();
          host.post({ type: "chat", events: [...events] });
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
  }

  state(): ChatState {
    return this.chat?.state() ?? { running: false, elsewhere: false, previous: false };
  }

  /** Sends the first words at once, and what follows in beats for as long as there is more. */
  private flush(): void {
    this.beat = this.unsent.size ? setTimeout(() => this.flush(), BEAT_MS) : undefined;
    for (const [itemId, text] of this.unsent) this.host.post({ type: "chatDelta", itemId, text });
    this.unsent.clear();
  }

  private async ask(chat: ChatService, text: string): Promise<void> {
    this.asked = true;
    try {
      await chat.ask(text);
    } catch (err) {
      // Refused before anything was sent, unless an earlier question is still being answered.
      this.asked = chat.state().running && !chat.state().elsewhere;
      throw err;
    }
  }

  handle(msg: ChatMessage): Promise<void> | void {
    if (!this.chat) throw new Error("No project is open.");
    switch (msg.type) {
      case "loadChat":
        return this.chat.show();
      case "askCoordinator":
        return this.ask(this.chat, msg.text);
      case "stopCoordinator":
        return this.chat.stop();
      case "newChat":
        return this.chat.newChat();
      case "previousChat":
        return this.chat.previousChat();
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
