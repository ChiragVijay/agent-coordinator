import { randomBytes } from "node:crypto";
import {
  DEFAULT_MEMORY,
  duplicateHeadings,
  hashBody,
  parseMemory,
  serializeMemory,
  type ParsedMemory,
  type ParsedSection,
} from "../memory";
import type { Editor, MemoryMeta, MemoryProposal, MemorySectionView, MemoryView, SectionMeta } from "../schema";
import { KeyedQueue } from "./fsutil";
import type { Store } from "./store";

export type WriteResult =
  /** What the section said before (null when it is new), and whose it was, to undo it by. */
  | { applied: true; before: string | null; by: Editor }
  | { applied: false; proposal: MemoryProposal };

export class MemoryError extends Error {}

/**
 * Reads and writes memory.md section by section and enforces the one memory rule: the
 * coordinator never changes or removes a line of a section the user last edited. It may add to
 * one; any other change becomes a proposal that the user accepts or dismisses.
 *
 * Who last edited a section is tracked in memory.meta.json together with the hash of the body
 * we last wrote. If memory.md was changed outside the extension (any editor, git pull), the
 * hash no longer matches and that section counts as edited by the user.
 */
export class MemoryService {
  private readonly lock = new KeyedQueue();

  constructor(
    private readonly store: Store,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Creates memory.md with empty default sections (coordinator-owned, so a first draft can fill them). */
  async ensure(): Promise<void> {
    await this.serial(async () => {
      if (await this.store.readMemory()) return;
      await this.store.writeMemory(DEFAULT_MEMORY);
      await this.store.writeMemoryMeta(this.metaFor(parseMemory(DEFAULT_MEMORY), "coordinator"));
    });
  }

  async view(): Promise<MemoryView> {
    const file = await this.store.readMemory();
    const parsed = parseMemory(file?.text ?? "");
    const meta = await this.store.readMemoryMeta();
    const externalTime = file ? file.mtime.toISOString() : null;
    const sections: MemorySectionView[] = parsed.sections.map((s) => {
      const record = recordFor(meta, s);
      return record
        ? { heading: s.heading, body: s.body, updatedBy: record.updatedBy, updatedAt: record.updatedAt }
        : { heading: s.heading, body: s.body, updatedBy: "user", updatedAt: externalTime };
    });
    const { proposals } = await this.store.readProposals();
    return { preamble: parsed.preamble, sections, proposals };
  }

  /**
   * Sets a section's body (creating the section if needed). A coordinator write that would change
   * what the user wrote, or any of its writes with `ask`, becomes a proposal instead.
   */
  writeSection(heading: string, body: string, by: Editor, opts: { reason?: string | undefined; ask?: boolean } = {}): Promise<WriteResult> {
    return this.serial(async () => {
      const current = await this.view();
      assertUniqueHeading(current.sections, heading);
      const existing = current.sections.find((s) => s.heading === heading);
      const was = { before: existing?.body ?? null, by: existing?.updatedBy ?? by };
      if (existing && existing.body.trim() === body.trim() && by === "coordinator") return { applied: true, ...was };
      const theirs = existing?.updatedBy === "user";
      if (by === "coordinator" && (opts.ask || (theirs && !keepsLines(existing.body, body)))) {
        const proposal: MemoryProposal = {
          id: `p-${randomBytes(6).toString("hex")}`,
          heading,
          before: existing?.body ?? "",
          after: body,
          by,
          createdAt: this.now().toISOString(),
          ...(opts.reason ? { reason: opts.reason } : {}),
        };
        const stored = await this.store.readProposals();
        // One open proposal per section: a newer one replaces the older.
        const others = stored.proposals.filter((p) => p.heading !== heading);
        await this.store.writeProposals({ v: 1, proposals: [...others, proposal] });
        return { applied: false, proposal };
      }
      // A section the user wrote stays theirs, with what was added to it.
      await this.apply(heading, body, theirs ? "user" : by);
      return { applied: true, ...was };
    });
  }

  /** Puts a section back as it was before a change, unless it has changed again since. */
  undo(heading: string, change: { before: string | null; after: string; by: Editor }): Promise<void> {
    return this.serial(async () => {
      const now = (await this.view()).sections.find((s) => s.heading === heading);
      if (now?.body.trim() !== change.after.trim()) {
        throw new MemoryError(`${heading} has changed since. Edit it on the Memory page instead.`);
      }
      await this.apply(heading, change.before, change.by);
    });
  }

  addSection(heading: string): Promise<void> {
    return this.serial(async () => {
      const view = await this.view();
      if (view.sections.some((s) => s.heading === heading)) return;
      await this.apply(heading, "", "user");
    });
  }

  /** Applies a proposal. The user approved the text, so the section stays user-owned. */
  acceptProposal(id: string): Promise<void> {
    return this.serial(async () => {
      const stored = await this.store.readProposals();
      const proposal = stored.proposals.find((p) => p.id === id);
      if (!proposal) throw new MemoryError("That suggestion is no longer there.");
      assertUniqueHeading((await this.view()).sections, proposal.heading);
      await this.apply(proposal.heading, proposal.after, "user");
      await this.store.writeProposals({ v: 1, proposals: stored.proposals.filter((p) => p.id !== id) });
    });
  }

  dismissProposal(id: string): Promise<void> {
    return this.serial(async () => {
      const stored = await this.store.readProposals();
      await this.store.writeProposals({ v: 1, proposals: stored.proposals.filter((p) => p.id !== id) });
    });
  }

  /** Writes a section; without a `body` it goes. */
  private async apply(heading: string, body: string | null, by: Editor): Promise<void> {
    const file = await this.store.readMemory();
    const parsed = parseMemory(file?.text ?? DEFAULT_MEMORY);
    const meta = await this.store.readMemoryMeta();
    const cleanBody = (body ?? "").replace(/\r\n?/g, "\n").trim();

    // Sections edited outside the extension keep their attribution to the user.
    const nextMeta: MemoryMeta = { v: 1, sections: {} };
    const at = this.now().toISOString();
    for (const s of parsed.sections) {
      nextMeta.sections[s.heading] = recordFor(meta, s) ?? {
        updatedBy: "user",
        updatedAt: file?.mtime.toISOString() ?? at,
        hash: hashBody(s.body),
      };
    }

    const target = parsed.sections.find((s) => s.heading === heading);
    if (target) target.body = cleanBody;
    else parsed.sections.push({ heading, body: cleanBody });
    nextMeta.sections[heading] = { updatedBy: by, updatedAt: at, hash: hashBody(cleanBody) };
    if (body === null) {
      parsed.sections = parsed.sections.filter((s) => s.heading !== heading);
      delete nextMeta.sections[heading];
    }

    // Keep the file's own line endings, so a CRLF file edited on Windows is not rewritten whole.
    const text = serializeMemory(parsed);
    await this.store.writeMemory(file?.text.includes("\r\n") ? text.replace(/\n/g, "\r\n") : text);
    await this.store.writeMemoryMeta(nextMeta);
  }

  private metaFor(parsed: ParsedMemory, by: Editor): MemoryMeta {
    const at = this.now().toISOString();
    const meta: MemoryMeta = { v: 1, sections: {} };
    for (const s of parsed.sections) meta.sections[s.heading] = { updatedBy: by, updatedAt: at, hash: hashBody(s.body) };
    return meta;
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    return this.lock.run("memory", task);
  }
}

/** Every line of `before` is still in `after`, in the same order: something was added at most. */
function keepsLines(before: string, after: string): boolean {
  const lines = after.split("\n").map((l) => l.trimEnd());
  let at = 0;
  return before.split("\n").every((raw) => {
    const line = raw.trimEnd();
    if (!line) return true;
    const found = lines.indexOf(line, at);
    at = found + 1;
    return found >= 0;
  });
}

/**
 * Our record of who last wrote a section, or null when the body no longer matches what we
 * wrote: then someone changed memory.md outside the extension, and the edit is the user's.
 */
function recordFor(meta: MemoryMeta, section: ParsedSection): SectionMeta | null {
  const record = meta.sections[section.heading];
  return record && record.hash === hashBody(section.body) ? record : null;
}

/** Refuses to write to a heading that more than one section uses, since either could be meant. */
function assertUniqueHeading(sections: readonly { heading: string }[], heading: string): void {
  if (duplicateHeadings(sections).has(heading)) {
    throw new MemoryError(
      `memory.md has more than one section called "${heading}". Rename or merge them in the file, then try again.`,
    );
  }
}
