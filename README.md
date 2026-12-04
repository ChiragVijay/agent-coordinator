# Agent Desk

A VS Code extension that gives any repository a project coordinator: persistent project memory, named threads that each run your own coding agent in its own git worktree, and a coordinator chat that summarizes threads, keeps memory current, and routes new asks.

> **Status:** placeholder (`0.0.1`, "coming soon"). The extension currently contributes a sidebar view that explains what is planned.

## Layout

```
packages/
  extension/   VS Code extension host code (bundled with esbuild); also the published package
  webview/     React + Vite UI rendered inside the sidebar webview
  core/        Editor-agnostic logic (memory, threads, store); empty for now
  adapters/    One package per agent adapter (Codex, ACP); none yet
```

## Develop

Requires Node 22+ and pnpm 10.

```sh
pnpm install
pnpm build        # webview (Vite) then extension (esbuild)
pnpm typecheck
pnpm lint
pnpm package      # writes agent-desk.vsix at the repo root
```

To try it, open the repo in VS Code and run the extension with **Run Extension** (F5), or install the `.vsix` with **Extensions: Install from VSIX...**.

## Release

`.github/workflows/publish.yml` publishes to the Visual Studio Marketplace (Trusted Publishing via OIDC) and Open VSX. It only runs when started by hand from the Actions tab.

## License

MIT. See [LICENSE](LICENSE).
