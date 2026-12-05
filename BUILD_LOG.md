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
