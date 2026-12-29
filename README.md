# Agent Coordinator

A VS Code extension that gives any repository a project coordinator: one conversation that knows the project and everything going on in it, a memory every agent starts with, and tasks that each run your own coding agent, in a git worktree when they change code.

> **Status:** preview, milestone M3. The coordinator starts tasks and follows up on them, and Codex runs in them with review and merge.

![Home, Tasks, a task that asks before it runs a command, and a review, in several themes and with sample data](docs/sidebar.png)

## How it works

- **Home** is one conversation per project, for good. The coordinator answers questions itself. For work it starts tasks, or passes your message to the task already on it, and each shows there as a live card.
- **When a task it gave out is done**, the coordinator is told, reads the result, and reports or takes the next step. After 3 follow-ups in a row it asks before it starts more.
- **Tasks at once:** 5 by default (`agentCoordinator.tasks.atOnce`, 1 to 10). Only tasks that are working count. The rest are queued. A task that builds on another starts once that one is merged. Tasks you start yourself do not wait.
- **Settling a task:** right-click it, or point at its row, to mark it as done or archive it. A task marked as done keeps its changes, and is no longer in "Needs you" until something happens in it. The coordinator leaves it alone.
- **After merging** you can review the task's history and start a new task for further work. Archive and cleanup remove a copy along with its installed packages, build output and caches, but keep one with other ignored files, such as a `.env` that was changed there. Move those out, or use Discard, which deletes the copy and everything in it.
- **Where a task works:** in its own worktree when it changes code, in your folder without write access when it only looks, or in your folder with it when you ask for that (one at a time, nothing to merge).
- **Setting up worktrees:** on the Settings page, give a command such as `pnpm install` and the ignored files to copy, such as `.env`. Each new worktree gets both before Codex starts in it. What suits the project is also offered once, before your first task that gets a worktree. If that fails, the task waits for **Try again** or **Start anyway**.
- **Memory** keeps itself up to date from the conversation and from finished tasks. Each change shows on Home with **Undo**.
- **Theme:** the sidebar follows VS Code, or uses one of its own eight themes (`agentCoordinator.theme`, colors in `packages/webview/src/themes.css`). High contrast in VS Code always comes first.

All of this can be changed on the **Settings** page, in the sidebar's three-dot menu. It is saved in VS Code's own settings, except how worktrees are set up (see below).

In the code and on disk a task is called a *thread*, its name in earlier versions, and Home is the *chat*.

## How state is stored

Everything is plain text, behind one `Store` interface (`packages/core/src/node/store.ts`). The setting `agentCoordinator.storage` picks the root: a folder for the repository in VS Code's extension storage (default, private), or `.coordinator/` in the repo (memory travels with the code; event logs are git-ignored). Either way the project belongs to the repository's main checkout, so every VS Code window on the repository, including one opened on a subfolder or a worktree, sees the same tasks. A window running a task's turn holds a lease in `live/`; the others show that task as running in another window and leave it alone. New tasks start from the branch the window has checked out, and merge back into the folder that has that branch checked out (the main folder, or the linked worktree they started from).

```
project.json             id, name, storage mode, schema version
memory.md                the memory page, plain Markdown, editable anywhere
memory.meta.json         who last edited each section (you or the coordinator)
memory.proposals.json    coordinator changes waiting for you to accept or dismiss
threads/<id>.jsonl       append-only event log, the source of truth for a task
threads/<id>.json        snapshot rebuilt from the log
chat.jsonl               the conversation on Home (git-ignored)
live/                    which window is running a turn now (git-ignored)
```

Worktrees live outside the store and outside the repository, in a folder next to it named after it, so they never show up in the repository's search or file watching:

```
~/code/my-app/                  the repository
~/code/my-app.worktrees/<id>/   a task's worktree, on branch ac/<id>
```

The setting `agentCoordinator.worktreesFolder` picks another folder (relative paths start from the repository, `~` is your home folder). Existing worktrees stay where they are. When a task was free to choose and changed nothing, its copy is removed after an hour, and comes back if the task goes on.

### Setting up a worktree

A new worktree has only what is in git, and Codex's sandbox has no network to install the rest. So the extension does it, when a worktree is made or made again, right before Codex starts:

- **The files** are copied from the main folder. Only files git ignores are, so a merge cannot commit them, and nothing the branch has is replaced. Links that lead out of the project or out of the worktree are refused. A copy that was not changed does not keep a worktree on disk.
- **The command** runs in the worktree with the system's shell (`cmd.exe` on Windows, `/bin/sh` elsewhere), outside Codex's sandbox and with your own permissions.
- **Only you can change either.** They are kept per repository in VS Code's storage for the extension, not in the repository or in its `.vscode/settings.json`, where a task or a merge could change them.
- **Its scripts are your branch's.** The command can run scripts from the worktree (an install script in `package.json`, say), which are those of the branch the task starts from. When a task's own commits are in there, because its worktree was removed and made again, it asks you first.
- **What it prints** stays out of the task's log, since it can hold secrets. **Show output** opens it in a terminal, for as long as the window is open.

The menu in each message box picks the model and how hard it thinks, from what Codex offers on your account. The coordinator's choice is saved in your settings (`agentCoordinator.coordinator.model` and `.reasoning`); a task's stays with that task. `agentCoordinator.tasks.model` and `.reasoning` are the default for tasks. Left empty, both follow your Codex config.

## What the agents may do

- **The coordinator only reads.** It is one Codex session per project in a read-only sandbox that never asks to leave it, and it does not start if Codex does not confirm that sandbox. What it wants done comes back as a list of tasks and messages, which the extension carries out, or shows as suggestions to click when `agentCoordinator.coordinator.startTasks` is off. It writes to the project memory, by the rule below.
- **A read-only task** runs in the same read-only sandbox, in your folder.
- **A task that changes code works freely inside its own worktree**, or in your folder when you chose that, in Codex's `workspace-write` sandbox with approval policy `on-request`: no writes elsewhere (except the temp folder) and no network. Going outside, forced deletes and edits to `.git`, `.codex` or `.agents` ask you first. If Codex does not confirm that sandbox, every command asks.
- **Every agent starts with the project memory.** When it changes, open sessions get the new text with their next message.

Rules the code enforces: the coordinator may add to a section you wrote, but changing or removing your words is a proposal you accept or dismiss, including for edits you made to `memory.md` by hand; worktrees are only removed with `git worktree remove`, never forced, except when you confirm Discard; nothing merges until you press Merge, and a merge that would conflict stops before the base branch is touched.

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

Open **Actions**, pick **Publish**, press **Run workflow** and choose how to raise the version:

| Choice | From 0.2.0 it publishes |
| --- | --- |
| `patch` | 0.2.1 |
| `minor` | 0.3.0 |
| `major` | 1.0.0 |
| `current` | 0.2.0, the version in `packages/extension/package.json`. For the first release |

It runs all the checks on Linux, Windows and macOS, publishes to the Visual Studio Marketplace, and then puts the version on `main`: in `package.json`, over what was **Unreleased** in the changelog, and as a tag such as `v0.2.0`. A choice that would skip a version or publish one twice stops in the first minutes. **Only try it** does everything but publish.

Write what is new under `## Unreleased` at the top of `packages/extension/CHANGELOG.md`; add that heading again after a release. Do not merge into `main` while a run is going: it stops before it publishes if `main` has changed.

When a run fails, the error at its top says whether to use **Re-run failed jobs** or to start a new run. If a check failed because the code needs a fix, merge the fix and start a new run.

If a version is published but a re-run cannot record it on `main`, do it by hand. This is for a `patch` that published 0.2.1, with the commit that the run started from:

```sh
git fetch --tags && git checkout <commit>
node scripts/release.mjs patch
git commit -am "Release 0.2.1" && git tag v0.2.1
git checkout main && git pull && git merge v0.2.1
git push origin main v0.2.1
```

Before the first run, once:

1. Make the repository public. The store page loads its picture from `main`, its links lead here, and GitHub's free plan has the next step for public repositories only.
2. In the repository's **Settings > Environments**, make an environment named `release`. Under **Deployment branches**, pick **Selected branches and tags** and add a rule for the branch `main`. Then nothing can be published from another branch.
3. On the Marketplace's [publisher page](https://marketplace.visualstudio.com/manage), open the publisher `chiragvijay`, then **Trusted Publishing** and **Create**. Policy name: anything, such as `Publish`. Repository owner `ChiragVijay`, repository `agent-coordinator`, workflow `publish.yml`, environment `release`. There is no token to store.
4. Run **Publish** with `current`.

Open VSX is off unless it is ticked. It only accepts a trusted publisher for an extension that already exists, so its very first release is by hand: download the `release` package from a Publish run, run `npx ovsx publish agent-coordinator.vsix -p <token>`, register the trusted publisher, then delete the token.

## License

MIT. See [LICENSE](LICENSE).
