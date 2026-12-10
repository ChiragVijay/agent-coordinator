# Build log

One dated line per decision or surprise.

- 2026-12-04: M0 placeholder skeleton: pnpm workspace with `extension`, `webview`, `core`, `adapters/*`; goal is to publish a "coming soon" 0.0.1 to lock the name.
- 2026-12-04: Plain Vite 8 for the webview instead of Vite+; Vite+ bundles its own linter, formatter and test runner, which is more than a placeholder needs. Revisit at M1.
- 2026-12-04: Lint with oxlint, typecheck with TypeScript 7 (`tsc`); typescript-eslint still caps TypeScript below 6.1, so ESLint is skipped for now.
- 2026-12-04: Node 22 in CI: `@vscode/vsce` 4.x requires Node >= 22. The extension bundle still targets the VS Code host runtime.
- 2026-12-04: `engines.vscode` set to ^1.100.0 for broad reach; `@types/vscode` pinned to match.
- 2026-12-04: Extension is fully bundled, so `vsce package --no-dependencies` (avoids vsce's npm-only dependency walk under pnpm).
- 2026-12-04: Publisher ID `chiragvijay` is a placeholder until the Marketplace publisher and Open VSX namespace exist; both must match `publisher` exactly, including case.
- 2026-12-04: License MIT by default; MIT vs Apache-2.0 still open.
- 2026-12-04: Marketplace icon is PNG (SVG icons are rejected); the activity bar icon is a monochrome SVG, which VS Code requires for theming.
- 2026-12-04: Open VSX publishes via trusted publishing only, no `OVSX_PAT` secret. Open VSX rejects a trusted-publisher registration for an extension with no version, so 0.0.1 goes up once by hand with a throwaway token.
- 2026-12-04: Renamed to Agent Coordinator (`chiragvijay.agent-coordinator`, repo ChiragVijay/agent-coordinator): `agent-desk` / "Agent Desk" was already taken on the VS Code Marketplace by another publisher.
- 2026-12-04: New logo, "segmented ring" (one core, three arcs: the coordinator and its threads). Source SVG in `assets/logo/icon.svg`; `media/icon.png` is rendered from it at 256 px.
- 2026-12-05: 0.0.2: dropped the "reserves the name" wording from the README and sidebar; republished to the Marketplace.
- 2026-12-07: M1 started: memory + threads, no agent adapters yet.
- 2026-12-07: Core split into a browser-safe entry (`@agent-coordinator/core`: Zod schemas, protocol, Markdown parsing, event reducer) and a Node entry (`@agent-coordinator/core/node`: files, git, services), via package `exports`, so the webview never pulls in `fs`.
- 2026-12-07: "Two backends" turned out to be one `FileStore` with two roots: the layout is identical, so the only mode-specific code is the repo-mode `.gitignore` and where `wt/` lives.
- 2026-12-07: The thread log is the source of truth; `threads/<id>.json` is a cache. On load every thread is rebuilt by replaying its log and the snapshot is repaired if it disagrees. Fine at M1 log sizes; revisit (snapshot + tail) once agent events make logs large in M2.
- 2026-12-07: Durability: whole files are written temp + fsync + rename + dir fsync; JSONL appends fsync each line. A torn last line is skipped on replay, and the next append starts a fresh line first so one crash never corrupts two records.
- 2026-12-07: Per-file promise queues serialize writers inside the extension host; no cross-process locking (one VS Code window per workspace is the assumption).
- 2026-12-07: Memory attribution lives in `memory.meta.json` with a hash of each section body as we last wrote it. A hash mismatch means a hand edit, which counts as the user's, so the coordinator cannot overwrite edits made in any editor or by `git pull`.
- 2026-12-07: Starter memory sections are owned by the coordinator, so its first draft (M3) can fill them; accepting a coordinator proposal keeps the section user-owned, since the user approved the text.
- 2026-12-07: One open proposal per section; a newer one replaces the older.
- 2026-12-07: Thread ids are slugs of the name (`ac/<slug>` branch, `wt/<slug>` worktree), de-duplicated against logs, branches and folders; validated against a strict pattern before touching the file system.
- 2026-12-07: Archive never forces: a dirty worktree is kept and the thread records why. Branches are kept on archive (restore recreates the worktree from them). Only Discard, after a modal confirm in the extension host, force-removes the worktree and deletes the branch; the log stays.
- 2026-12-07: Thread snapshots and logs are git-ignored in repo mode (they hold machine-local worktree paths); memory, meta, proposals, summaries and handoffs are committed.
- 2026-12-07: Switching storage copies the store to the new root (worktrees stay put, threads keep absolute paths) and leaves the old copy in place.
- 2026-12-07: Shared-folder mode is shown as "coming later" in the New thread form; still an open question.
- 2026-12-07: Icons are the design's own 16px stroke SVGs inline, not codicons, to match the A2 sidebar design without loading a font.
- 2026-12-07: Bundle sizes: extension.js 473 KB and webview index.js 336 KB minified, mostly React and Zod 4. Try `zod/mini` if size matters.
- 2026-12-07: No @vscode/test-cli integration tests yet: the build sandbox could not download VS Code. Covered by 41 Vitest tests on core (real git in temp repos) plus a stubbed-`vscode` smoke run of the bundled extension.
- 2026-12-10: Review pass on M1. Controller reloads now run one at a time (overlapping reloads leaked a file watcher each). Discard records a removed worktree even when git refuses to delete the branch, and a second discard is a no-op. Memory suggestions diff against the section as it is now, since Accept replaces whatever is there.
- 2026-12-10: Two sections with the same heading (from a hand edit or a git merge) are read-only in the sidebar, and every write to that heading is refused with a message to rename one in memory.md; before, saving the second one silently wrote into the first. Storage switching keeps never overwriting the other copy (decided).
