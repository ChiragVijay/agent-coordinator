import * as vscode from "vscode";
import type { ChatState, HostMessage, WebviewMessage } from "@agent-coordinator/core";
import { type ChatHooks, ChatService, type AgentAdapter, type Workspace } from "@agent-coordinator/core/node";

type ChatMessage = Extract<
  WebviewMessage,
  { type: "loadChat" | "askCoordinator" | "stopCoordinator" | "newChat" | "takeSuggestion" | "dismissSuggestion" }
>;

/** What the coordinator needs from the rest of the extension. */
export interface CoordinatorHost extends Pick<ChatHooks, "createThread" | "messageThread" | "changesOf" | "failed" | "log"> {
  agent: AgentAdapter;
  /** This window's id in leases. */
  window: string;
  post(message: HostMessage): void;
  /** Something in the state the views show may have changed. */
  stateChanged(): void;
}

/** How often to look at the log while another window's coordinator answers, besides watching it. */
const ELSEWHERE_POLL_MS = 5000;

/** Connects the coordinator chat to the views, and keeps it in step with other windows on the project. */
export class Coordinator implements vscode.Disposable {
  private chat: ChatService | null = null;
  /** The project the chat belongs to: its store, and the checkout its agent reads. */
  private key: string | null = null;
  private watcher: vscode.FileSystemWatcher | undefined;
  private timer: NodeJS.Timeout | undefined;
  private readonly focus: vscode.Disposable;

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
          host.post({ type: "appendChat", events: [...events] });
          host.stateChanged();
        },
        replaced: (events) => host.post({ type: "chat", events: [...events] }),
        delta: (itemId, text) => host.post({ type: "chatDelta", itemId, text }),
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

  async state(): Promise<ChatState> {
    return (await this.chat?.state()) ?? { running: false, elsewhere: false };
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
      case "newChat":
        return this.chat.newChat();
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
      // Watching the file misses some changes (network drives) and never tells of a window that died.
      if ((await chat.state()).elsewhere) this.scheduleSync(ELSEWHERE_POLL_MS);
    } catch (err) {
      this.host.log(`could not read the coordinator chat: ${String(err)}`);
    }
  }
}
