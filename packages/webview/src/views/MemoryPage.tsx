import { useState } from "react";
import { diffLines, duplicateHeadings, type MemoryProposal, type MemorySectionView } from "@agent-coordinator/core";
import { Icon } from "../components/Icon";
import { ago, agoPhrase } from "../components/time";
import { send } from "../host";
import { useStore } from "../store";

/**
 * The memory page reads like a doc. Sections are edited in place; a coordinator change to a
 * section you edited shows up as a diff to accept or dismiss, never applied silently.
 */
export function MemoryPage() {
  const app = useStore((s) => s.app)!;
  const [adding, setAdding] = useState("");

  if (!app.project) {
    return (
      <section className="empty pad">
        <h2>No project open</h2>
        <p className="muted">{app.repo.ok ? "Open a folder to keep project memory." : app.repo.reason}</p>
      </section>
    );
  }

  const { memory } = app;
  const latest = memory.sections
    .filter((s) => s.updatedAt)
    .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))[0];
  const live = app.threads.filter((t) => t.status !== "archived");
  const duplicated = duplicateHeadings(memory.sections);

  return (
    <div className="memory pad">
      <header className="memory-head">
        <div className="grow col">
          <h1>Project memory</h1>
          <span className="mono muted small">
            {app.project.storageMode === "repo" ? ".coordinator/ in the repo" : "extension storage"}
            {latest?.updatedAt && ` · ${who(latest)}, ${agoPhrase(latest.updatedAt)}`}
          </span>
        </div>
        <button type="button" className="btn btn-ghost" onClick={() => send({ type: "openMemoryFile" })}>
          <Icon name="file" />
          Open file
        </button>
      </header>

      {memory.proposals.map((p) => (
        <Proposal
          key={p.id}
          proposal={p}
          current={memory.sections.find((s) => s.heading === p.heading)?.body ?? ""}
        />
      ))}

      {memory.sections.map((s, i) => (
        <Section key={`${i}:${s.heading}`} section={s} duplicated={duplicated.has(s.heading)} />
      ))}

      <section className="mem-section">
        <div className="mem-head">
          <h2 className="grow">Thread summaries</h2>
          <span className="mono muted small">auto</span>
        </div>
        {live.length === 0 ? (
          <p className="muted">Each thread's summary shows here once it has done some work.</p>
        ) : (
          <ul className="summaries">
            {live.map((t) => (
              <li key={t.id}>
                <strong>{t.name}</strong>{" "}
                <span className="muted">{firstLine(app.summaries[t.id]) ?? "No summary yet"}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <form
        className="add-section"
        onSubmit={(e) => {
          e.preventDefault();
          const heading = adding.trim();
          if (heading) send({ type: "addSection", heading });
          setAdding("");
        }}
      >
        <input
          className="text-input"
          placeholder="Add a section, e.g. Risks"
          aria-label="New section heading"
          maxLength={80}
          value={adding}
          onChange={(e) => setAdding(e.target.value)}
        />
        <button type="submit" className="btn btn-secondary" disabled={!adding.trim()}>
          Add
        </button>
      </form>
    </div>
  );
}

function who(s: MemorySectionView): string {
  return s.updatedBy === "user" ? "you" : "coordinator";
}

function firstLine(text: string | undefined): string | null {
  const line = text?.split("\n").find((l) => l.trim() && !l.startsWith("#"));
  return line ? line.replace(/^[-*]\s*/, "") : null;
}

/** A section whose heading another section shares is read-only here: a save could not say which one it meant. */
function Section({ section: s, duplicated }: { section: MemorySectionView; duplicated: boolean }) {
  const [draft, setDraft] = useState<string | null>(null);
  const editing = draft !== null;
  const save = () => {
    if (draft !== null && draft.trim() !== s.body.trim()) send({ type: "saveSection", heading: s.heading, body: draft });
    setDraft(null);
  };
  return (
    <section className="mem-section">
      <div className="mem-head">
        <h2 className="grow">{s.heading}</h2>
        <span className="mono muted small">
          {who(s)}
          {s.updatedAt ? ` · ${ago(s.updatedAt)}` : ""}
        </span>
        {!editing && !duplicated && (
          <button type="button" className="icon-btn reveal" aria-label={`Edit ${s.heading}`} onClick={() => setDraft(s.body)}>
            <Icon name="edit" size={12} />
          </button>
        )}
      </div>
      {editing ? (
        <div className="editor">
          <textarea
            className="text-input"
            autoFocus
            rows={Math.max(3, draft.split("\n").length + 1)}
            value={draft}
            aria-label={`${s.heading} text`}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) save();
              if (e.key === "Escape") setDraft(null);
            }}
          />
          <div className="row">
            <button type="button" className="btn" onClick={save}>
              Save
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setDraft(null)}>
              Cancel
            </button>
            <span className="muted small">Markdown. Ctrl+Enter to save.</span>
          </div>
        </div>
      ) : s.body || duplicated ? (
        <Markdownish text={s.body} />
      ) : (
        <button type="button" className="placeholder" onClick={() => setDraft("")}>
          Nothing here yet. Click to write.
        </button>
      )}
      {duplicated && (
        <p className="muted small">
          Another section is also called “{s.heading}”. Rename one in memory.md to edit it here.
        </p>
      )}
    </section>
  );
}

/**
 * Accepting replaces the section with the proposal's text, so the diff is taken from what the
 * section says now, not from when the proposal was made: a later edit of yours shows up as a
 * removed line instead of disappearing silently.
 */
function Proposal({ proposal: p, current }: { proposal: MemoryProposal; current: string }) {
  const lines = diffLines(current, p.after).filter((l) => l.kind !== "same");
  return (
    <section className="proposal" aria-label={`Suggested change to ${p.heading}`}>
      <div className="card-title">
        <Icon name="sparkle" />
        <span>
          Suggested change to <strong>{p.heading}</strong>
        </span>
      </div>
      {p.reason && <p className="muted small">{p.reason}</p>}
      <div className="diff mono">
        {lines.map((l, i) => (
          <div key={i} className={`diff-${l.kind}`}>
            <span className="diff-sign" aria-label={l.kind === "add" ? "added" : "removed"}>
              {l.kind === "add" ? "+" : "−"}
            </span>
            <span className="diff-text">{l.text}</span>
          </div>
        ))}
      </div>
      <div className="row">
        <button type="button" className="btn btn-secondary" onClick={() => send({ type: "acceptProposal", id: p.id })}>
          <Icon name="check" />
          Accept
        </button>
        <button type="button" className="btn btn-ghost" onClick={() => send({ type: "dismissProposal", id: p.id })}>
          Dismiss
        </button>
        <span className="muted small">You edited this section</span>
      </div>
    </section>
  );
}

/** Renders the few Markdown shapes memory uses (bullets, paragraphs, code) without HTML injection. */
function Markdownish({ text }: { text: string }) {
  const blocks: { kind: "ul" | "p" | "pre"; lines: string[] }[] = [];
  let fence = false;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      fence = !fence;
      if (fence) blocks.push({ kind: "pre", lines: [] });
      continue;
    }
    const last = blocks[blocks.length - 1];
    if (fence && last) last.lines.push(line);
    else if (/^\s*[-*]\s+/.test(line)) {
      const item = line.replace(/^\s*[-*]\s+/, "");
      if (last?.kind === "ul") last.lines.push(item);
      else blocks.push({ kind: "ul", lines: [item] });
    } else if (line.trim()) {
      if (last?.kind === "p") last.lines.push(line);
      else blocks.push({ kind: "p", lines: [line] });
    } else blocks.push({ kind: "p", lines: [] });
  }
  return (
    <div className="md">
      {blocks.map((b, i) =>
        b.kind === "ul" ? (
          <ul key={i}>
            {b.lines.map((l, j) => (
              <li key={j}>
                <Inline text={l} />
              </li>
            ))}
          </ul>
        ) : b.kind === "pre" ? (
          <pre key={i}>{b.lines.join("\n")}</pre>
        ) : b.lines.length ? (
          <p key={i}>
            <Inline text={b.lines.join(" ")} />
          </p>
        ) : null,
      )}
    </div>
  );
}

function Inline({ text }: { text: string }) {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return (
    <>
      {parts.map((p, i) =>
        p.startsWith("`") && p.endsWith("`") && p.length > 1 ? (
          <code key={i}>{p.slice(1, -1)}</code>
        ) : p.startsWith("**") && p.endsWith("**") && p.length > 3 ? (
          <strong key={i}>{p.slice(2, -2)}</strong>
        ) : (
          p
        ),
      )}
    </>
  );
}
