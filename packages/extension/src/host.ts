import type * as vscode from "vscode";
import type { HostMessage } from "@agent-coordinator/core";
import type { AgentRunner, Git, ThreadService } from "@agent-coordinator/core/node";

/** What the controller lends to the parts of its work that have files of their own. */
export interface Host {
  readonly log: vscode.LogOutputChannel;
  /** The open project's threads, or null when it has none (no project, or no git repository). */
  threads(): ThreadService | null;
  runner(): AgentRunner | null;
  /** The open repository, for reading what its threads changed. */
  repository(): { git: Git; root: string } | null;
  post(message: HostMessage): void;
  /** Sends the views the current state in a moment. */
  schedulePush(): void;
}
