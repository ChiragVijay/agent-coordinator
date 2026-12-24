import { useEffect, useRef, useState } from "react";
import { diffLines, duplicateHeadings, type MemoryProposal, type MemorySectionView } from "@agent-coordinator/core";
import { Ago } from "../components/Ago";
import { Icon } from "../components/Icon";
import { Markdown } from "../components/Markdown";
import { NoRepo } from "../components/notices";
import { usePending } from "../components/usePending";
import { send } from "../host";
import { sectionBox, useStore } from "../store";

/**
 * The memory page reads like a doc. Sections are edited in place; a coordinator change to a
 * section you edited shows up as a diff to accept or dismiss, never applied silently.
 */
export function MemoryPage({ show }: { show: string | undefined }) {
  const app = useStore((s) => s.app)!;
  const [adding, setAdding] = useState("");
  const page = useRef<HTMLDivElement>(null);
  // Opened from the chat's line about a change: go to the section it is about.
  useEffect(() => {
    if (!show) return;
    const box = page.current;
    const target = box?.querySelector<HTMLElement>(`[data-section="${CSS.escape(show)}"]`);
    if (!box || !target) return;
    // Not scrollIntoView: that also moves the frames VS Code puts around this page, for good.
    box.scrollTop += target.getBoundingClientRect().top - box.getBoundingClientRect().top;
    target.focus({ preventScroll: true });
  }, [show]);

  if (!app.project) return <NoRepo app={app} />;
  const { memory } = app;
  const duplicated = duplicateHeadings(memory.sections);

  return (
    <div className="scroll pad memory" ref={page}>
      <header className="memory-head">
        <div className="grow">
          <h1>Project memory</h1>
          <p className="muted small">
            Every chat and thread starts with this. {app.project.storageMode === "repo" ? "Kept in the repo, in .coordinator/." : "Private to this computer."}
          </p>
        </div>
        <button
          type="button"
          className="icon-btn"
          aria-label="Open memory.md in the editor"
          title="Open memory.md in the editor"
          onClick={() => send({ type: "openMemoryFile" })}
        >
          <Icon name="file" />
        </button>
      </header>

      {memory.proposals.map((p) => (
        <Proposal key={p.id} proposal={p} current={memory.sections.find((s) => s.heading === p.heading)?.body ?? ""} />
      ))}

      {memory.sections.map((s, i) => (
        <Section key={`${i}:${s.heading}`} section={s} duplicated={duplicated.has(s.heading)} />
      ))}

      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          if (adding.trim()) send({ type: "addSection", heading: adding.trim() });
          setAdding("");
        }}
      >
        <input
          className="text-input grow"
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

/** A section whose heading another section shares is read-only here: a save could not say which one it meant. */
function Section({ section: s, duplicated }: { section: MemorySectionView; duplicated: boolean }) {
  const box = sectionBox(s.heading);
  const draft = useStore((st) => st.drafts[box]);
  const saving = useStore((st) => st.sending[box] !== undefined);
  const { setDraft, clearBox, submit } = useStore.getState();
  const edit = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const editing = draft !== undefined && !duplicated;
  const save = () => {
    if (draft === undefined || saving) return;
    if (draft.trim() === s.body.trim()) clearBox(box);
    else submit(box, draft, { type: "saveSection", heading: s.heading, body: draft });
  };
  // The text stays in the box until the section has changed, so a refused save loses nothing.
  useEffect(() => {
    if (useStore.getState().sending[box] !== undefined) clearBox(box);
  }, [s.body, box, clearBox]);
  // The button that was pressed is gone; the keyboard follows into the box, and back out.
  const wasEditing = useRef(editing);
  useEffect(() => {
    if (wasEditing.current !== editing && document.activeElement === document.body) (editing ? input : edit).current?.focus();
    wasEditing.current = editing;
  }, [editing]);
  return (
    <section className="mem-section" data-section={s.heading} tabIndex={-1} aria-label={s.heading}>
      <div className="mem-head">
        <h2 className="grow">{s.heading}</h2>
        {s.updatedAt && s.body.trim() && (
          <span className="muted small">
            {s.updatedBy === "user" ? "you" : "coordinator"} <Ago ts={s.updatedAt} />
          </span>
        )}
        {!editing && !duplicated && (
          <button type="button" ref={edit} className="icon-btn" aria-label={`Edit ${s.heading}`} title="Edit" onClick={() => setDraft(box, s.body)}>
            <Icon name="edit" size={12} />
          </button>
        )}
      </div>
      {editing ? (
        <form
          className="stack-tight"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <textarea
            className="text-input"
            ref={input}
            rows={Math.max(3, draft.split("\n").length + 1)}
            value={draft}
            aria-label={`${s.heading} text`}
            onChange={(e) => setDraft(box, e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) save();
              if (e.key === "Escape" && draft === s.body) clearBox(box);
            }}
          />
          <div className="row">
            <button type="submit" className="btn" title="Ctrl+Enter or ⌘Enter" disabled={saving}>
              Save
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => clearBox(box)}>
              Cancel
            </button>
          </div>
        </form>
      ) : s.body ? (
        <Markdown text={s.body} />
      ) : (
        !duplicated && <p className="muted small">Nothing here yet.</p>
      )}
      {duplicated && (
        <p className="muted small">Another section is also called “{s.heading}”. Rename one in memory.md to edit it here.</p>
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
  const [answering, answer] = usePending();
  const lines = diffLines(current, p.after).filter((l) => l.kind !== "same");
  const reply = (type: "acceptProposal" | "dismissProposal") => {
    answer();
    send({ type, id: p.id });
  };
  return (
    <section className="suggestion" aria-label={`Suggested change to ${p.heading}`} data-section={p.heading} tabIndex={-1}>
      <div className="suggestion-head">
        <span className="muted small">The coordinator suggests a change to</span>
        <strong>{p.heading}</strong>
      </div>
      {p.reason && <p className="muted small">{p.reason}</p>}
      <div className="diff mono framed">
        {lines.map((l, i) => (
          <div key={i} className={`diff-${l.kind}`}>
            <span className="diff-sign" role="img" aria-label={l.kind === "add" ? "added" : "removed"}>
              {l.kind === "add" ? "+" : "−"}
            </span>
            <span className="diff-text">{l.text}</span>
          </div>
        ))}
      </div>
      <div className="row">
        <button type="button" className="btn" disabled={answering} onClick={() => reply("acceptProposal")}>
          Accept
        </button>
        <button type="button" className="btn btn-ghost" disabled={answering} onClick={() => reply("dismissProposal")}>
          Dismiss
        </button>
      </div>
    </section>
  );
}
