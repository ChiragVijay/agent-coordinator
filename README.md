# Agent Coordinator

A VS Code extension that gives any repository a project coordinator: a chat that knows the project and everything going on in it, a memory every agent starts with, and threads that each run your own coding agent in its own git worktree.

> **Status:** milestone M3 (unreleased; `0.1.0` is M1): the coordinator chat works, and Codex runs inside threads with review and merge. GitHub Copilot arrives in M4.

## How state is stored

Everything is plain text, behind one `Store` interface (`packages/core/src/node/store.ts`). The setting `agentCoordinator.storage` picks the root: a folder for the repository in VS Code's extension storage (default, private), or `.coordinator/` in the repo (memory travels with the code; event logs are git-ignored). Either way the project belongs to the repository's main checkout, so every VS Code window on the repository, including one opened on a subfolder or a worktree, sees the same threads. A window running a thread's turn holds a lease in `live/`; the others show that thread as running in another window and leave it alone. New threads start from the branch the window has checked out, and merge back into the folder that has that branch checked out (the main folder, or the linked worktree they started from).

```
project.json             id, name, storage mode, schema version
memory.md                the memory page, plain Markdown, editable anywhere
memory.meta.json         who last edited each section (you or the coordinator)
memory.proposals.json    coordinator changes waiting for you to accept or dismiss
threads/<id>.jsonl       append-only event log, the source of truth for a thread
threads/<id>.json        snapshot rebuilt from the log
chat.jsonl               the coordinator chat (git-ignored); New chat moves the old one aside
live/                    which window is running a turn now (git-ignored)
```

Worktrees live outside the store and outside the repository, in a folder next to it named after it, so they never show up in the repository's search or file watching:

```
~/code/my-app/                  the repository
~/code/my-app.worktrees/<id>/   each thread's worktree, on branch ac/<id>
```

The setting `agentCoordinator.worktreesFolder` picks another folder (relative paths start from the repository, `~` is your home folder). Existing threads keep their worktrees where they are.

The menus under each message box pick the model and how hard it thinks, from what Codex offers on your account. The coordinator's choice is saved in your settings (`agentCoordinator.coordinator.model` and `.reasoning`); a thread's stays with that thread. `agentCoordinator.threads.model` and `.reasoning` are the default for threads. Left empty, both follow your Codex config.

## What the agents may do

- **The coordinator only reads.** It is one Codex session per project in a read-only sandbox that never asks to leave it, and it does not start if Codex does not confirm that sandbox. What it wants done comes back as suggestions you click. It writes to the project memory, by the rule below.
- **A thread's agent works freely inside its own worktree**, in Codex's `workspace-write` sandbox with approval policy `on-request`: no writes elsewhere (except the temp folder) and no network. Going outside, forced deletes and edits to `.git`, `.codex` or `.agents` ask you first. If Codex does not confirm that sandbox, every command asks.
- **Every agent starts with the project memory.** When it changes, open sessions get the new text with their next message.

Rules the code enforces: the coordinator never overwrites a section you last edited (it files a proposal instead, including for edits you made to `memory.md` by hand); worktrees are only removed with `git worktree remove`, never forced, except when you confirm Discard; nothing merges until you press Merge, and a merge that would conflict stops before the base branch is touched.

## Layout

```
packages/
  extension/   VS Code extension host code (bundled with esbuild); also the published package
  webview/     React + Vite UI rendered inside the sidebar webview
  core/        Editor-agnostic logic: schemas and protocol (browser-safe), store, memory and threads (core/node)
  adapters/    One package per agent adapter: codex/ (Codex app-server over stdio); ACP comes later
```

## Develop

Requires Node 22+ and pnpm 10.

```sh
pnpm install
pnpm build        # webview (Vite) then extension (esbuild)
pnpm typecheck
pnpm lint
pnpm test         # Vitest: core (real git in temp folders), the Codex adapter, and every sidebar screen in a small DOM
pnpm package      # writes agent-coordinator.vsix at the repo root
```

`pnpm --filter @agent-coordinator/webview dev` serves the sidebar in a browser with sample data. The URL parameters for each screen and state are listed at the top of `packages/webview/src/devHost.ts`.

`pnpm --filter agent-coordinator test:vscode` runs the tests inside a real VS Code; set `AC_VSCODE` to the executable of an installed one to skip the download. Set `AC_CODEX` to a `codex` executable and `pnpm test` also checks the adapter against the real Codex, with a scripted model and no account.

To try it, open the repo in VS Code and run the extension with **Run Extension** (F5), or install the `.vsix` with **Extensions: Install from VSIX...**.

## Release

`.github/workflows/publish.yml` publishes to the Visual Studio Marketplace and Open VSX with trusted publishing (short-lived OIDC tokens, no stored secrets). It only runs when started by hand from the Actions tab.

Open VSX only accepts a trusted publisher for an extension that already exists, so the very first Open VSX release is a one-time manual step: download `agent-coordinator.vsix` from a green CI run, run `npx ovsx publish agent-coordinator.vsix -p <token>`, register the trusted publisher, then delete the token. Run the workflow with Open VSX unchecked until then.

## License

MIT. See [LICENSE](LICENSE).
