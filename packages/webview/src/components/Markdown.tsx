import { memo } from "react";

type Block = { kind: "ul" | "ol" | "p" | "pre" | "h"; lines: string[]; start?: number };

const LIST = /^\s*(?:[-*+]|(\d+)[.)])\s+/;

function parse(text: string): Block[] {
  const blocks: Block[] = [];
  let fence = false;
  // A blank line ends the block above it.
  let ended = true;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      fence = !fence;
      if (fence) blocks.push({ kind: "pre", lines: [] });
      ended = true;
      continue;
    }
    const last = blocks.at(-1);
    if (fence) {
      last?.lines.push(line);
      continue;
    }
    if (!line.trim()) {
      ended = true;
      continue;
    }
    const item = LIST.exec(line);
    const heading = /^#{1,6}\s+(.*)/.exec(line);
    if (heading) {
      blocks.push({ kind: "h", lines: [heading[1] ?? ""] });
      ended = true;
      continue;
    }
    if (item) {
      const kind = item[1] ? "ol" : "ul";
      const rest = line.slice(item[0].length);
      // Items with blank lines between them are still one list.
      if (last?.kind === kind) last.lines.push(rest);
      else blocks.push({ kind, lines: [rest], start: Number(item[1] ?? 1) });
    } else if (!ended && last && (last.kind === "p" || last.kind === "ul" || last.kind === "ol")) {
      last.lines[last.lines.length - 1] += `\n${line.trim()}`;
    } else blocks.push({ kind: "p", lines: [line.trim()] });
    ended = false;
  }
  return blocks;
}

/**
 * Renders the Markdown that memory and agents' replies use: headings, lists, paragraphs, code,
 * bold and web links. Everything becomes plain elements, so text can never inject HTML.
 */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      {parse(text).map((b, i) => {
        if (b.kind === "pre") return <pre key={i} className="well">{b.lines.join("\n")}</pre>;
        if (b.kind === "ul" || b.kind === "ol") {
          const List = b.kind;
          return (
            <List key={i} {...(b.kind === "ol" && { start: b.start })}>
              {b.lines.map((l, j) => (
                <li key={j}>
                  <Inline text={l} />
                </li>
              ))}
            </List>
          );
        }
        const Text = b.kind === "h" ? "strong" : "p";
        return (
          <Text key={i}>
            <Inline text={b.lines.join("\n")} />
          </Text>
        );
      })}
    </div>
  );
});

function Inline({ text }: { text: string }) {
  // Bold may be left open at the end: that is how it looks while the reply is still arriving.
  return text.split(/(`[^`]+`|\*\*(?=\S)[^*]+(?:\*\*|\*?$)|\[[^\]]+\]\([^)\s]+\))/g).map((p, i) => {
    if (/^`[^`]+`$/.test(p)) return <code key={i}>{p.slice(1, -1)}</code>;
    if (/^\*\*[^*]/.test(p)) return <strong key={i}>{p.replaceAll("*", "")}</strong>;
    const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(p);
    if (!link) return p;
    // Only web links go anywhere; a path to a file reads as code.
    return /^https?:\/\//.test(link[2] ?? "") ? (
      <a key={i} href={link[2]} title={link[2]}>
        {link[1]}
      </a>
    ) : (
      <code key={i}>{link[1]}</code>
    );
  });
}
