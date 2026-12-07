import { promises as fs } from "node:fs";
import * as path from "node:path";
import {
  Handoff,
  MemoryMeta,
  MemoryProposals,
  Project,
  SCHEMA_VERSION,
  Thread,
  ThreadEvent,
  type StorageMode,
} from "../schema";
import {
  appendJsonLine,
  exists,
  isNotFound,
  KeyedQueue,
  readJsonLines,
  readTextOrNull,
  writeFileAtomic,
  type JsonlRead,
} from "./fsutil";

/**
 * Everything Agent Coordinator persists for one workspace. The layout is the same in both
 * storage modes; only the root differs (extension storage, or `.coordinator/` in the repo):
 *
 *   project.json             id, name, storage mode, schema version
 *   memory.md                the memory page, plain Markdown
 *   memory.meta.json         who last edited each section, and the hash we last wrote
 *   memory.proposals.json    coordinator changes waiting for the user
 *   threads/<id>.json        snapshot of the thread (a cache of its log)
 *   threads/<id>.jsonl       append-only events
 *   threads/<id>.summary.md  the thread's summary (written by the coordinator from M3)
 *   handoffs/<id>.json       notes from one thread (or an MCP client) to another
 *   wt/<id>/                 the thread's git worktree
 */
export interface Store {
  readonly mode: StorageMode;
  readonly root: string;
  /** Folder new worktrees are created in. */
  readonly worktreeRoot: string;

  loadProject(): Promise<Project | null>;
  saveProject(project: Project): Promise<void>;

  readMemory(): Promise<{ text: string; mtime: Date } | null>;
  writeMemory(text: string): Promise<void>;
  readMemoryMeta(): Promise<MemoryMeta>;
  writeMemoryMeta(meta: MemoryMeta): Promise<void>;
  readProposals(): Promise<MemoryProposals>;
  writeProposals(proposals: MemoryProposals): Promise<void>;
  /** Absolute path of memory.md, for opening it in an editor and watching it. */
  readonly memoryFile: string;

  listThreadIds(): Promise<string[]>;
  readThread(id: string): Promise<Thread | null>;
  saveThread(thread: Thread): Promise<void>;
  appendEvent(event: ThreadEvent): Promise<void>;
  readEvents(threadId: string): Promise<JsonlRead<ThreadEvent>>;
  readSummary(threadId: string): Promise<string | null>;
  writeSummary(threadId: string, text: string): Promise<void>;

  listHandoffs(): Promise<Handoff[]>;
  saveHandoff(handoff: Handoff): Promise<void>;
}

/** Thrown when files on disk were written by a newer build than this one. */
export class NewerSchemaError extends Error {
  constructor(found: number) {
    super(
      `This project's data was written by a newer version of Agent Coordinator (schema ${found}, this build reads ${SCHEMA_VERSION}). Update the extension.`,
    );
  }
}

const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

function assertId(id: string): string {
  if (!ID.test(id)) throw new Error(`Invalid id: ${JSON.stringify(id)}`);
  return id;
}

/** Files ignored in repo mode: logs and local snapshots stay private, memory is committed. */
export const REPO_GITIGNORE = `# Agent Coordinator: memory, summaries and handoffs are committed;
# event logs, thread snapshots (machine-local paths) and worktrees are not.
threads/*.jsonl
threads/*.json
wt/
*.tmp-*
`;

export class FileStore implements Store {
  readonly worktreeRoot: string;
  readonly memoryFile: string;
  private readonly queue = new KeyedQueue();

  constructor(
    readonly root: string,
    readonly mode: StorageMode,
  ) {
    this.worktreeRoot = path.join(root, "wt");
    this.memoryFile = path.join(root, "memory.md");
  }

  /** Creates the root folder, and in repo mode its .gitignore, if they are missing. */
  async ensureLayout(): Promise<void> {
    await fs.mkdir(path.join(this.root, "threads"), { recursive: true });
    await fs.mkdir(path.join(this.root, "handoffs"), { recursive: true });
    if (this.mode === "repo") {
      const ignore = path.join(this.root, ".gitignore");
      if (!(await exists(ignore))) await writeFileAtomic(ignore, REPO_GITIGNORE);
    }
  }

  private p(...parts: string[]): string {
    return path.join(this.root, ...parts);
  }

  private async readJson<T>(file: string, parse: (raw: unknown) => T): Promise<T | null> {
    const text = await readTextOrNull(file);
    if (text === null) return null;
    return parse(JSON.parse(text));
  }

  private writeJson(file: string, value: unknown): Promise<void> {
    return this.queue.run(file, () => writeFileAtomic(file, JSON.stringify(value, null, 2) + "\n"));
  }

  async loadProject(): Promise<Project | null> {
    return this.readJson(this.p("project.json"), (raw) => {
      const version = (raw as { schemaVersion?: unknown }).schemaVersion;
      if (typeof version === "number" && version > SCHEMA_VERSION) throw new NewerSchemaError(version);
      return Project.parse(migrateProject(raw));
    });
  }

  saveProject(project: Project): Promise<void> {
    return this.writeJson(this.p("project.json"), project);
  }

  async readMemory(): Promise<{ text: string; mtime: Date } | null> {
    try {
      const [text, stat] = await Promise.all([fs.readFile(this.memoryFile, "utf8"), fs.stat(this.memoryFile)]);
      return { text, mtime: stat.mtime };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  writeMemory(text: string): Promise<void> {
    return this.queue.run(this.memoryFile, () => writeFileAtomic(this.memoryFile, text));
  }

  async readMemoryMeta(): Promise<MemoryMeta> {
    const meta = await this.readJsonLenient(this.p("memory.meta.json"), MemoryMeta);
    return meta ?? { v: 1, sections: {} };
  }

  writeMemoryMeta(meta: MemoryMeta): Promise<void> {
    return this.writeJson(this.p("memory.meta.json"), meta);
  }

  async readProposals(): Promise<MemoryProposals> {
    const p = await this.readJsonLenient(this.p("memory.proposals.json"), MemoryProposals);
    return p ?? { v: 1, proposals: [] };
  }

  writeProposals(proposals: MemoryProposals): Promise<void> {
    return this.writeJson(this.p("memory.proposals.json"), proposals);
  }

  /** Sidecar files are rebuildable, so a corrupt one is treated as missing rather than fatal. */
  private async readJsonLenient<T>(file: string, schema: { safeParse(v: unknown): { success: boolean; data?: T } }) {
    try {
      return await this.readJson(file, (raw) => {
        const r = schema.safeParse(raw);
        return r.success ? (r.data as T) : null;
      });
    } catch (err) {
      if (err instanceof SyntaxError) return null;
      throw err;
    }
  }

  async listThreadIds(): Promise<string[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.p("threads"));
    } catch (err) {
      if (isNotFound(err)) return [];
      throw err;
    }
    const ids = new Set<string>();
    for (const n of names) {
      const m = /^([a-z0-9][a-z0-9-]*)\.(json|jsonl)$/.exec(n);
      if (m?.[1]) ids.add(m[1]);
    }
    return [...ids].sort();
  }

  async readThread(id: string): Promise<Thread | null> {
    return this.readJsonLenient(this.p("threads", `${assertId(id)}.json`), Thread);
  }

  saveThread(thread: Thread): Promise<void> {
    return this.writeJson(this.p("threads", `${assertId(thread.id)}.json`), thread);
  }

  appendEvent(event: ThreadEvent): Promise<void> {
    const file = this.p("threads", `${assertId(event.threadId)}.jsonl`);
    return this.queue.run(file, () => appendJsonLine(file, ThreadEvent.parse(event)));
  }

  readEvents(threadId: string): Promise<JsonlRead<ThreadEvent>> {
    const file = this.p("threads", `${assertId(threadId)}.jsonl`);
    return this.queue.run(file, () =>
      readJsonLines(file, (raw) => {
        const r = ThreadEvent.safeParse(raw);
        return r.success ? r.data : null;
      }),
    );
  }

  readSummary(threadId: string): Promise<string | null> {
    return readTextOrNull(this.p("threads", `${assertId(threadId)}.summary.md`));
  }

  writeSummary(threadId: string, text: string): Promise<void> {
    const file = this.p("threads", `${assertId(threadId)}.summary.md`);
    return this.queue.run(file, () => writeFileAtomic(file, text));
  }

  async listHandoffs(): Promise<Handoff[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.p("handoffs"));
    } catch (err) {
      if (isNotFound(err)) return [];
      throw err;
    }
    const out: Handoff[] = [];
    for (const n of names.filter((n) => n.endsWith(".json")).sort()) {
      const h = await this.readJsonLenient(this.p("handoffs", n), Handoff);
      if (h) out.push(h);
    }
    return out;
  }

  saveHandoff(handoff: Handoff): Promise<void> {
    return this.writeJson(this.p("handoffs", `${assertId(handoff.id)}.json`), handoff);
  }
}

/** Upgrades older project.json shapes to the current schema. Version 1 is the first. */
function migrateProject(raw: unknown): unknown {
  return raw;
}

/**
 * Copies one store's files into another root when the user switches storage mode. Worktrees
 * are not moved: they are registered with git at their absolute paths, which threads keep.
 * The old root is left in place so nothing is lost.
 */
export async function copyStore(from: string, to: string): Promise<void> {
  if (!(await exists(from))) return;
  await fs.mkdir(to, { recursive: true });
  await fs.cp(from, to, {
    recursive: true,
    force: false,
    errorOnExist: false,
    filter: (src) => {
      const rel = path.relative(from, src);
      return rel !== "wt" && !rel.startsWith(`wt${path.sep}`) && rel !== ".gitignore" && !/\.tmp-/.test(rel);
    },
  });
}
