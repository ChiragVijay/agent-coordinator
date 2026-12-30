# How it works

What Agent Coordinator does behind the sidebar, where it keeps things, and what the agents may do. For using it, start with the [README](../README.md).

In the code and on disk a task is called a *thread*, and Home is the *chat*.

## The coordinator and its tasks

- **Follow-ups:** when a task the coordinator gave out is done, it is told, reads the result, and reports or takes the next step. After 3 follow-ups in a row it asks before it starts more.
- **Tasks at once:** 5 by default (`agentCoordinator.tasks.atOnce`, 1 to 10). Only tasks that are working count. The rest are queued. A task that builds on another starts once that one is merged. If you discard or archive that one instead, the task asks you whether to start anyway. Tasks you start yourself do not wait.
- **Take back** is under a message that is still queued, also one that the coordinator has for a task at work. The message is not sent, and its text goes into the task's message box. A new task stays, as "Not started", and what builds on it goes on waiting. A message sent after that no longer waits for the task that this one built on. The coordinator sees that you took it back. While another window runs the task, take it back there.
- **When your Codex plan runs out:** a task that is stopped by it is paused, with the time of the reset, and nothing more starts from the queue. After the reset, paused tasks go on where they were, then the queue, as many at once as you allow. The same goes for the coordinator's last answer. If it is refused again without a later time, or fails before it gets anything done because the computer is not online yet, it tries again after 2, 5 and 15 minutes, then waits for you. When only one model has run out, only tasks on that model wait. It also waits for you when Codex does not say when there is more, as with an API key that has run out of credit, and when the reset was more than 3 days ago. **Don't resume by itself** is for one task, and **Resume by itself** in Settings (`agentCoordinator.usage.autoResume`) for all of them. A message, archiving it or marking it as done ends the pause too. The sidebar has to have been opened in a VS Code window on the project; with several windows, one of them goes on with each task.
- **Where a task works:** in its own worktree when it changes code, in your folder without write access when it only looks, or in your folder with it when you ask for that (one at a time, nothing to merge).
- **Mark as done or archive:** right-click a task, or point at its row. A task marked as done keeps its changes, and is no longer in "Needs you" until something happens in it. The coordinator leaves it alone.
- **The number on the icon:** one for each task under "Needs you" (it asks for approval, its merge failed, it stopped, it cannot start as the task it builds on was put away, or it is ready to review) and one for each answer of the coordinator that is new. An answer that only tells of tasks that are counted already, or that you have dealt with since, adds nothing. Answers are seen once Home is open in the window you are in, and then in every window. A task counts until you answer, merge, archive or mark it as done. An approval counts only in the window that runs the task. VS Code shows the number once the sidebar has been opened in a window.
- **Models:** the menu in each message box picks the model and how hard it thinks, from what Codex offers on your account. The coordinator's choice is saved in your settings (`agentCoordinator.coordinator.model` and `.reasoning`); a task's stays with that task. `agentCoordinator.tasks.model` and `.reasoning` are the default for tasks. Left empty, both follow your Codex config.
- **After merging** you can review the task's history and start a new task for further work. Archive and cleanup remove a copy along with its installed packages, build output and caches, but keep one with other ignored files, such as a `.env` that was changed there. Move those out, or use Discard, which deletes the copy and everything in it.

## What the agents may do

- **The coordinator only reads.** It is one Codex session per project in a read-only sandbox that never asks to leave it, and it does not start if Codex does not confirm that sandbox. What it wants done comes back as a list of tasks and messages, which the extension carries out, or shows as suggestions to click when `agentCoordinator.coordinator.startTasks` is off. It writes to the project memory, by the rule below.
- **A read-only task** runs in the same read-only sandbox, in your folder.
- **A task that changes code works freely inside its own worktree**, or in your folder when you chose that, in Codex's `workspace-write` sandbox with approval policy `on-request`: no writes elsewhere (except the temp folder) and no network. Going outside, forced deletes and edits to `.git`, `.codex` or `.agents` ask you first. If Codex does not confirm that sandbox, every command asks.
- **Every agent starts with the project memory.** When it changes, open sessions get the new text with their next message.

Rules the code enforces: the coordinator may add to a section you wrote, but changing or removing your words is a proposal you accept or dismiss, including for edits you made to `memory.md` by hand; worktrees are only removed with `git worktree remove`, never forced, except when you confirm Discard; nothing merges until you press Merge, and a merge that would conflict stops before the base branch is touched.

## Where things are kept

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

## Setting up a worktree

A new worktree has only what is in git, and Codex's sandbox has no network to install the rest. So the extension does it, when a worktree is made or made again, right before Codex starts. You give the command and the files on the **Settings** page. What suits the project is also offered once, before your first task that gets a worktree. If the setup fails, the task waits for **Try again** or **Start anyway**.

- **The files** are copied from the main folder. Only files git ignores are, so a merge cannot commit them, and nothing the branch has is replaced. Links that lead out of the project or out of the worktree are refused. A copy that was not changed does not keep a worktree on disk.
- **The command** runs in the worktree with the system's shell (`cmd.exe` on Windows, `/bin/sh` elsewhere), outside Codex's sandbox and with your own permissions.
- **Only you can change either.** They are kept per repository in VS Code's storage for the extension, not in the repository or in its `.vscode/settings.json`, where a task or a merge could change them.
- **Its scripts are your branch's.** The command can run scripts from the worktree (an install script in `package.json`, say), which are those of the branch the task starts from. When a task's own commits are in there, because its worktree was removed and made again, it asks you first.
- **What it prints** stays out of the task's log, since it can hold secrets. **Show output** opens it in a terminal, for as long as the window is open.
