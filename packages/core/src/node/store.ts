import { promises as fs } from "node:fs";
import * as path from "node:path";
import type { z } from "zod";
import { ChatEvent } from "../chat";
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
  renameWithRetry,
  writeFileAtomic,
  type JsonlRead,
  type JsonlTail,
  readJsonLinesFrom,
} from "./fsutil";

/**
 * Everything Agent Coordinator persists for one repository (every window on it shares this
 * folder). The layout is the same in both
 * storage modes; only the root differs (extension storage, or `.coordinator/` in the repo):
 *
 *   project.json             id, name, storage mode, schema version
 *   memory.md                the memory page, plain Markdown
 *   memory.meta.json         who last edited each section, and the hash we last wrote
 *   memory.proposals.json    coordinator changes waiting for the user
 *   chat.jsonl               the coordinator chat, append-only; "New chat" moves it to chat-<time>.jsonl
 *   threads/<id>.json        snapshot of the thread (a cache of its log)
 *   threads/<id>.jsonl       append-only events
 *   threads/<id>.summary.md  the thread's summary (written by the coordinator from M3)
 *   handoffs/<id>.json       notes from one thread (or an MCP client) to another
 *   live/<id>.json           the window running the thread's turn now (see TurnLeases)
 *   live/chat/               the same for the coordinator chat, apart so no thread's name can match it
 *
 * Worktrees are not stored here; see `worktreeRoot`.
 */
export interface Store {
  readonly mode: StorageMode;
  readonly root: string;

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
  /** The log's complete lines from byte `from` on, to pick up what another window wrote. */
  readEventsFrom(threadId: string, from: number): Promise<JsonlTail<ThreadEvent>>;
  readSummary(threadId: string): Promise<string | null>;
  writeSummary(threadId: string, text: string): Promise<void>;

  listHandoffs(): Promise<Handoff[]>;
  saveHandoff(handoff: Handoff): Promise<void>;

  readChat(): Promise<ChatEvent[]>;
  appendChat(event: ChatEvent): Promise<void>;
  /** Moves the chat's log aside, so the next line starts a new one. */
  setChatAside(at: Date): Promise<void>;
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

/** Reads a log line as an event, or null when it is not one (a damaged or unknown line). */
const lineOf =
  <T>(schema: z.ZodType<T>) =>
  (raw: unknown): T | null => {
    const r = schema.safeParse(raw);
    return r.success ? r.data : null;
  };
const validEvent = lineOf(ThreadEvent);
const validChatEvent = lineOf(ChatEvent);

function assertId(id: string): string {
  if (!ID.test(id)) throw new Error(`Invalid id: ${JSON.stringify(id)}`);
  return id;
}

/** Files ignored in repo mode: logs and local snapshots stay private, memory is committed. */
export const REPO_GITIGNORE = `# Agent Coordinator: memory, summaries and handoffs are committed;
# event logs and thread snapshots (machine-local paths) are not.
threads/*.jsonl
threads/*.json
chat*.jsonl
*.tmp-*
`;

export class FileStore implements Store {
  readonly memoryFile: string;
  private readonly queue = new KeyedQueue();

  constructor(
    readonly root: string,
    readonly mode: StorageMode,
  ) {
    this.memoryFile = path.join(root, "memory.md");
  }

  /** Creates the root folder, and in repo mode its .gitignore, if they are missing. */
  async ensureLayout(): Promise<void> {
    await fs.mkdir(path.join(this.root, "threads"), { recursive: true });
    await fs.mkdir(path.join(this.root, "handoffs"), { recursive: true });
    if (this.mode === "repo") {
      const ignore = path.join(this.root, ".gitignore");
      const text = await readTextOrNull(ignore);
      if (text === null) await writeFileAtomic(ignore, REPO_GITIGNORE);
      // Folders made before there was a chat do not list its log yet.
      else if (!text.includes("chat*.jsonl")) await writeFileAtomic(ignore, `${text.trimEnd()}\nchat*.jsonl\n`);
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
  private async readJsonLenient<T>(file: string, schema: z.ZodType<T>): Promise<T | null> {
    try {
      return await this.readJson(file, (raw) => {
        const r = schema.safeParse(raw);
        return r.success ? r.data : null;
      });
    } catch (err) {
      if (err instanceof SyntaxError) return null;
      throw err;
    }
  }

  async listThreadIds(): Promise<string[]> {
    const ids = new Set<string>();
    for (const n of await listDir(this.p("threads"))) {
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
      readJsonLines(file, validEvent),
    );
  }

  readEventsFrom(threadId: string, from: number): Promise<JsonlTail<ThreadEvent>> {
    const file = this.p("threads", `${assertId(threadId)}.jsonl`);
    return this.queue.run(file, () =>
      readJsonLinesFrom(file, from, validEvent),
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
    const names = await listDir(this.p("handoffs"));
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

  async readChat(): Promise<ChatEvent[]> {
    const file = this.p("chat.jsonl");
    return (await this.queue.run(file, () => readJsonLines(file, validChatEvent))).records;
  }

  appendChat(event: ChatEvent): Promise<void> {
    const file = this.p("chat.jsonl");
    return this.queue.run(file, () => appendJsonLine(file, ChatEvent.parse(event)));
  }

  setChatAside(at: Date): Promise<void> {
    const file = this.p("chat.jsonl");
    return this.queue.run(file, async () => {
      const name = `chat-${at.toISOString().replace(/[-:]|\.\d+Z/g, "")}`;
      let to = this.p(`${name}.jsonl`);
      for (let n = 2; await exists(to); n++) to = this.p(`${name}-${n}.jsonl`);
      if (await exists(file)) await renameWithRetry(file, to);
    });
  }
}

/** File names in a folder, or none when the folder does not exist yet. */
async function listDir(dir: string): Promise<string[]> {
  try {
    return await fs.readdir(dir);
  } catch (err) {
    if (isNotFound(err)) return [];
    throw err;
  }
}

/** Upgrades older project.json shapes to the current schema. Version 1 is the first. */
function migrateProject(raw: unknown): unknown {
  return raw;
}

/**
 * Copies one store's files into another root when the user switches storage mode. The old
 * root is left in place so nothing is lost. A `wt/` folder is skipped: preview builds kept
 * worktrees there, and a worktree is registered with git at its path, so it must not be copied.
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
      // Leases belong to the windows running turns now, not to a copy.
      if (rel === "live" || rel.startsWith(`live${path.sep}`) || rel === "moved.txt") return false;
      return rel !== "wt" && !rel.startsWith(`wt${path.sep}`) && rel !== ".gitignore" && !/\.tmp-/.test(rel);
    },
  });
}
