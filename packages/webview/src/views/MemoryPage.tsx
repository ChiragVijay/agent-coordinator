import { useEffect, useRef, useState } from "react";
import { diffLines, duplicateHeadings, type MemoryProposal, type MemorySectionView } from "@agent-coordinator/core";
import { Ago } from "../components/Ago";
import { DiffLine } from "../components/DiffLine";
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
  /** The section the user asked for last. It opens ready to type in. */
  const [added, setAdded] = useState<string | null>(null);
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
      <p className="muted small">
        Every chat and thread starts with this. {app.project.storageMode === "repo" ? "Kept in the repo, in .coordinator/." : "Private to this computer."}
      </p>

      {memory.proposals.map((p) => (
        <Proposal key={p.id} proposal={p} current={memory.sections.find((s) => s.heading === p.heading)?.body ?? ""} />
      ))}

      {memory.sections.map((s, i) => (
        <Section key={`${i}:${s.heading}`} section={s} duplicated={duplicated.has(s.heading)} fresh={s.heading === added} />
      ))}

      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          const heading = adding.trim();
          if (heading) send({ type: "addSection", heading });
          setAdded(heading);
          setAdding("");
        }}
      >
        <input
          className="input grow"
          placeholder="Add a section, e.g. Risks"
          aria-label="New section heading"
          maxLength={80}
          value={adding}
          onChange={(e) => setAdding(e.target.value)}
        />
        {adding.trim() && (
          <button type="submit" className="btn btn-secondary">
            Add
          </button>
        )}
      </form>
    </div>
  );
}

/** Into a box where its text ends, which is where one goes on writing, with the buttons under it in sight. */
function toEndOf(box: HTMLTextAreaElement): void {
  // Scrolled by hand below: the browser would also move the frames VS Code puts around this page.
  box.focus({ preventScroll: true });
  box.setSelectionRange(box.value.length, box.value.length);
  box.scrollTop = box.scrollHeight;
  const page = box.closest(".memory")!;
  page.scrollTop += Math.max(0, box.form!.getBoundingClientRect().bottom + 12 - page.getBoundingClientRect().bottom);
}

/** A section whose heading another section shares is read-only here: a save could not say which one it meant. */
function Section({ section: s, duplicated, fresh }: { section: MemorySectionView; duplicated: boolean; fresh: boolean }) {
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
  useEffect(() => {
    if (fresh && !s.body && useStore.getState().drafts[box] === undefined) setDraft(box, "");
  }, []);
  // The button that was pressed is gone; the keyboard follows into the box, and back out. It also
  // follows from the box that named a new section, unless that is in use for the next one.
  const wasEditing = useRef(editing);
  useEffect(() => {
    const { activeElement: at, body } = document;
    if (wasEditing.current !== editing && (at === body || (fresh && at instanceof HTMLInputElement && !at.value))) {
      if (editing) toEndOf(input.current!);
      else edit.current?.focus();
    }
    wasEditing.current = editing;
  }, [editing, fresh]);
  return (
    <section data-section={s.heading} tabIndex={-1} aria-label={s.heading}>
      <div className="mem-head">
        <h2 className="grow">{s.heading}</h2>
        {!editing && !duplicated && (
          <button type="button" ref={edit} className="icon-btn" aria-label={`Edit ${s.heading}`} title="Edit" onClick={() => setDraft(box, s.body)}>
            <Icon name="edit" />
          </button>
        )}
      </div>
      {/* What the user wrote needs no note. What the coordinator wrote does. */}
      {s.updatedAt && s.updatedBy === "coordinator" && s.body.trim() && (
        <p className="muted small">
          Written by the coordinator <Ago ts={s.updatedAt} inWords />
        </p>
      )}
      {editing ? (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <textarea
            className="input"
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
            <button type="button" className="btn btn-quiet" onClick={() => clearBox(box)}>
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
    <section className="card" aria-label={`Suggested change to ${p.heading}`} data-section={p.heading} tabIndex={-1}>
      <p>
        The coordinator suggests a change to <strong>{p.heading}</strong>
      </p>
      {p.reason && <p className="muted small">{p.reason}</p>}
      <div className="memory-diff">
        {lines.map((l, i) => (
          <DiffLine key={i} op={l.kind === "add" ? "+" : "-"}>
            {/* Memory is text, not code: a list item looks like one. */}
            {l.text.replace(/^(\s*)[-*+] /, "$1• ")}
          </DiffLine>
        ))}
      </div>
      <div className="row">
        <button type="button" className="btn btn-secondary" disabled={answering} onClick={() => reply("acceptProposal")}>
          Accept
        </button>
        <button type="button" className="btn btn-quiet" disabled={answering} onClick={() => reply("dismissProposal")}>
          Dismiss
        </button>
      </div>
    </section>
  );
}
