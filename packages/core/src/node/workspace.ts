import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { SCHEMA_VERSION, type Project, type Setup, type StorageMode } from "../schema";
import { TurnLeases } from "./lease";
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
  /** The checkout this window opened, when it is a linked worktree; new threads branch from its branch. */
  from?: string | undefined;
  /** Where new worktrees go. Defaults to a folder next to the repository (see `worktreeRoot`). */
  worktreeRoot?: string | undefined;
  git?: Git;
  /** What new worktrees get, asked for each time. Nothing by default. */
  setup?: () => Promise<Setup>;
  /** Identifies this VS Code window in turn leases; one id per window keeps them straight. */
  window?: string;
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
        from: opts.from,
        git: opts.git ?? new Git(),
        ...(opts.setup && { setup: opts.setup }),
        leases: new TurnLeases(path.join(opts.root, "live"), opts.window ? { window: opts.window } : {}),
      })
    : null;
  await threads?.load();
  return { project, store, memory, threads };
}

/**
 * The folder name, under the extension's global storage, of the project for a repository. It
 * is keyed to the repository's main checkout, so every VS Code window on that repository (its
 * root, a subfolder, a linked worktree, a .code-workspace file) opens the same project and sees
 * the same threads. The readable part is the folder's name; the hash keeps two repos that share
 * a name apart. Windows paths are compared without case, as the file system does.
 */
export async function projectFolderName(mainRoot: string, platform: NodeJS.Platform = process.platform): Promise<string> {
  const p = platform === "win32" ? path.win32 : path.posix;
  let full = p.resolve(mainRoot);
  if (platform === process.platform) {
    try {
      full = await fs.realpath(full);
    } catch {
      // Not on disk (tests, a removed folder): the resolved path still names it.
    }
  }
  const normalized = platform === "win32" ? full.replace(/\//g, "\\").toLowerCase() : full;
  const hash = createHash("sha256").update(normalized).digest("hex").slice(0, 12);
  const slug =
    p
      .basename(full)
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[-.]+|-+$/g, "")
      .slice(0, 40) || "project";
  return `${slug}-${hash}`;
}
