# Agent Coordinator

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
pnpm package      # writes agent-coordinator.vsix at the repo root
```

To try it, open the repo in VS Code and run the extension with **Run Extension** (F5), or install the `.vsix` with **Extensions: Install from VSIX...**.

## Release

`.github/workflows/publish.yml` publishes to the Visual Studio Marketplace and Open VSX with trusted publishing (short-lived OIDC tokens, no stored secrets). It only runs when started by hand from the Actions tab.

Open VSX only accepts a trusted publisher for an extension that already exists, so the very first Open VSX release is a one-time manual step: download `agent-coordinator.vsix` from a green CI run, run `npx ovsx publish agent-coordinator.vsix -p <token>`, register the trusted publisher, then delete the token. Run the workflow with Open VSX unchecked until then.

## License

MIT. See [LICENSE](LICENSE).
