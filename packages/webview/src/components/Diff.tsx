import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { FileDiff, type FileDiffMetadata, type FileDiffOptions, getFiletypeFromFileName, parseDiffFromFile, processFile } from "@pierre/diffs";
import type { DiffFile } from "@agent-coordinator/core";
import { type CodeTheme, bundledLanguages } from "./code";
import { lineAfter, patchOf } from "./patch";

/** Shiki's colours for code that go with each of the sidebar's own themes. */
const CODE: Record<string, CodeTheme> = {
  light: "light-plus",
  paper: "solarized-light",
  dark: "dark-plus",
  midnight: "tokyo-night",
  nord: "nord",
  dracula: "dracula",
  catppuccin: "catppuccin-mocha",
  solarized: "solarized-dark",
};

/** For "Auto", Shiki's own copies of VS Code's default themes. High contrast comes before any theme. */
function themeNow(): CodeTheme {
  const { classList, dataset } = document.body;
  if (classList.contains("vscode-high-contrast-light")) return "github-light-high-contrast";
  if (classList.contains("vscode-high-contrast")) return "github-dark-high-contrast";
  return CODE[dataset.look ?? ""] ?? (classList.contains("vscode-light") ? "light-plus" : "dark-plus");
}

/** VS Code changes the page's classes when the user picks another theme there. */
function onThemeChange(changed: () => void): () => void {
  const observer = new MutationObserver(changed);
  observer.observe(document.body, { attributeFilter: ["class", "data-look"] });
  return () => observer.disconnect();
}

const LOOK: FileDiffOptions<undefined, undefined> = {
  diffStyle: "unified",
  overflow: "wrap",
  disableFileHeader: true,
  diffIndicators: "classic",
  lineDiffType: "word",
  // The line numbers say where a part belongs, so a gap between parts is enough.
  hunkSeparators: "simple",
  // Lines wrap, so there is nothing to scroll sideways. VS Code's line colours are see-through
  // already, and mixing them with the background again would leave next to nothing.
  // The signs are drawn by CSS: the second text is what a screen reader says for them.
  unsafeCSS: `
    [data-code] { overflow: clip; scrollbar-gutter: auto; padding-bottom: 8px; }
    [data-line], [data-column-number] { --mix-light: 0% !important; --mix-dark: 0% !important; }
    [data-line][data-line-type="change-addition"]::before { content: "+" / "added: "; }
    [data-line][data-line-type="change-deletion"]::before { content: "−" / "removed: "; }
  `,
};

/** Draws one file's diff with Pierre's library, in the user's theme. A click on a line goes to `onLine`. */
function Rendered({ diff, options, onLine }: { diff: FileDiffMetadata; options?: typeof LOOK; onLine?: (line: number, side: "deletions" | "additions") => void }) {
  const theme = useSyncExternalStore(onThemeChange, themeNow);
  const place = useRef<HTMLDivElement>(null);
  const drawn = useRef<FileDiff | null>(null);
  const click = useRef(onLine);
  click.current = onLine;
  const clickable = !!onLine;

  useEffect(() => {
    const instance = new FileDiff();
    drawn.current = instance;
    return () => {
      instance.cleanUp();
      drawn.current = null;
    };
  }, []);

  useEffect(() => {
    const instance = drawn.current;
    if (!instance || !place.current) return;
    instance.setOptions({
      ...LOOK,
      ...options,
      theme,
      themeType: theme.includes("light") ? "light" : "dark",
      ...(clickable && {
        lineHoverHighlight: "both",
        onLineClick: (line) => {
          // The end of selecting text is a click too.
          if (getSelection()?.toString()) return;
          click.current?.(line.lineNumber, line.annotationSide);
        },
      }),
    });
    instance.render({ fileDiff: diff, containerWrapper: place.current });
  }, [diff, options, theme, clickable]);

  return <div ref={place} className="diff" />;
}

/**
 * Languages that are coloured as another one that is close. The library takes `.pl` for Prolog and
 * `.m` for Wolfram, but in a repository they are far more often Perl and Objective-C.
 */
const SIMILAR: Record<string, string> = {
  "angular-html": "html",
  "angular-ts": "typescript",
  json5: "jsonc",
  jsonl: "json",
  prolog: "perl",
  "vue-vine": "typescript",
  wolfram: "objective-cpp",
  xsl: "xml",
};

/** What to colour a file as. The library logs an error for a language that is not shipped, so that is plain text. */
export function codeLanguage(file: string): string {
  const lang = getFiletypeFromFileName(file);
  const known = SIMILAR[lang] ?? lang;
  return Object.hasOwn(bundledLanguages, known) ? known : "text";
}

/** A file's changes in a thread. */
export function FileChanges({ file, onLine }: { file: DiffFile; onLine: (line: number) => void }) {
  const diff = useMemo(() => {
    const parsed = processFile(patchOf(file), { isGitDiff: true });
    return parsed && { ...parsed, lang: codeLanguage(file.path) };
  }, [file]);
  if (!diff) return null;
  return <Rendered diff={diff} onLine={(line, side) => onLine(side === "additions" ? line : lineAfter(file, line))} />;
}

/** What would change in a text. It is not code, so a list item looks like one. */
export function TextChanges({ before, after }: { before: string; after: string }) {
  const diff = useMemo(() => {
    const side = (text: string) => ({ name: "memory.txt", contents: text && `${text.replace(/^(\s*)[-*+] /gm, "$1• ")}\n` });
    return parseDiffFromFile(side(before), side(after), { context: 1 });
  }, [before, after]);
  return <Rendered diff={diff} options={IN_TEXT} />;
}
const IN_TEXT: typeof LOOK = { disableLineNumbers: true };
