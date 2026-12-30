import * as vscode from "vscode";
import { DEFAULT_SETTINGS, MAX_LIMIT, type Settings, Theme } from "@agent-coordinator/core";

/** Every setting can differ per folder, so they are always read for the one that is open. */
export function configuration(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration("agentCoordinator", vscode.workspace.workspaceFolders?.[0]?.uri);
}

/** What the Settings page shows, as VS Code's settings have it now. */
export function readSettings(): Settings {
  const c = configuration();
  const text = (key: string) => c.get<string>(key)?.trim() || null;
  const flag = (key: string, usual: boolean) => {
    const value = c.get<unknown>(key);
    return typeof value === "boolean" ? value : usual;
  };
  const atOnce = Math.round(Number(c.get("tasks.atOnce")));
  return {
    theme: Theme.catch(DEFAULT_SETTINGS.theme).parse(c.get("theme")),
    coordinatorModel: { model: text("coordinator.model"), effort: text("coordinator.reasoning") },
    startTasks: flag("coordinator.startTasks", DEFAULT_SETTINGS.startTasks),
    taskModel: { model: text("tasks.model"), effort: text("tasks.reasoning") },
    tasksAtOnce: Number.isFinite(atOnce) ? Math.min(MAX_LIMIT, Math.max(1, atOnce)) : DEFAULT_SETTINGS.tasksAtOnce,
    autoMemory: flag("memory.automatic", DEFAULT_SETTINGS.autoMemory),
    removeAfterMerge: flag("worktrees.removeAfterMerge", DEFAULT_SETTINGS.removeAfterMerge),
    autoResume: flag("usage.autoResume", DEFAULT_SETTINGS.autoResume),
  };
}

export async function saveSettings(s: Partial<Settings>): Promise<void> {
  const values: [string, string | number | boolean | undefined][] = [
    ...(s.coordinatorModel
      ? ([["coordinator.model", s.coordinatorModel.model ?? ""], ["coordinator.reasoning", s.coordinatorModel.effort ?? ""]] as [string, string][])
      : []),
    ...(s.taskModel ? ([["tasks.model", s.taskModel.model ?? ""], ["tasks.reasoning", s.taskModel.effort ?? ""]] as [string, string][]) : []),
    ["theme", s.theme],
    ["coordinator.startTasks", s.startTasks],
    ["tasks.atOnce", s.tasksAtOnce],
    ["memory.automatic", s.autoMemory],
    ["worktrees.removeAfterMerge", s.removeAfterMerge],
    ["usage.autoResume", s.autoResume],
  ];
  for (const [key, value] of values) if (value !== undefined) await save(key, value);
}

/** Saves for every project, unless this one has a value of its own: then that is the one that counts. */
async function save(key: string, value: string | number | boolean): Promise<void> {
  const config = configuration();
  if (config.get(key) === value) return;
  const at = config.inspect(key);
  if (at?.workspaceFolderValue !== undefined) await config.update(key, value, vscode.ConfigurationTarget.WorkspaceFolder);
  else if (at?.workspaceValue !== undefined) await config.update(key, value, vscode.ConfigurationTarget.Workspace);
  // Back to the default leaves nothing behind in the user's file.
  else await config.update(key, value === at?.defaultValue ? undefined : value, vscode.ConfigurationTarget.Global);
}
