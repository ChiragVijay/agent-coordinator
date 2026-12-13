import { randomUUID } from "node:crypto";
import { SCHEMA_VERSION, type Project, type StorageMode } from "../schema";
import { Git } from "./git";
import { MemoryService } from "./memoryService";
import { FileStore } from "./store";
import { ThreadService } from "./threadService";
import { worktreeRoot } from "./worktrees";

export interface Workspace {
  project: Project;
  store: FileStore;
  memory: MemoryService;
  /** Null when the folder is not a git repository: memory still works, threads do not. */
  threads: ThreadService | null;
}

/**
 * Opens (or creates) the project stored at `root`: writes project.json and a starter
 * memory.md on first use, then loads every thread from its log.
 */
export async function openWorkspace(opts: {
  root: string;
  mode: StorageMode;
  name: string;
  repoRoot: string | null;
  /** Where new worktrees go. Defaults to a folder next to the repository (see `worktreeRoot`). */
  worktreeRoot?: string | undefined;
  git?: Git;
}): Promise<Workspace> {
  const store = new FileStore(opts.root, opts.mode);
  await store.ensureLayout();
  let project = await store.loadProject();
  if (!project) {
    project = {
      schemaVersion: SCHEMA_VERSION,
      id: randomUUID(),
      name: opts.name,
      storageMode: opts.mode,
      createdAt: new Date().toISOString(),
    };
    await store.saveProject(project);
  } else if (project.storageMode !== opts.mode) {
    project = { ...project, storageMode: opts.mode };
    await store.saveProject(project);
  }
  const memory = new MemoryService(store);
  await memory.ensure();
  const threads = opts.repoRoot
    ? new ThreadService(store, {
        repoRoot: opts.repoRoot,
        worktreeRoot: opts.worktreeRoot ?? worktreeRoot(opts.repoRoot),
        git: opts.git ?? new Git(),
      })
    : null;
  await threads?.load();
  return { project, store, memory, threads };
}
