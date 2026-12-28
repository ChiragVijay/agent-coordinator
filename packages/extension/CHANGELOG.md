# Changelog

## Unreleased

- **Home** is one conversation per project with a coordinator that runs the work. It reads your repository and knows the memory and every task. It answers questions, starts the tasks a request needs, shows them as live cards, and follows up when one is done. It cannot change files, and you review and merge everything. Turn off **Start tasks by itself** to have it ask first.
- Threads are called **tasks** now. The ones you have carry over.
- Up to 5 tasks work at once, or 1 to 10 as you set it. More wait in a queue, and a task that builds on another starts once that one is merged.
- A task gets a worktree only when it changes code. It can also read your folder without changing it, or edit your folder directly.
- New worktrees can be **set up** before Codex starts in them: on the Settings page, give a command such as `pnpm install` and the files to copy, such as `.env`. Both are suggested from what is in your project, there and once before your first task. A setup that fails says so, and waits for **Try again** or **Start anyway**.
- A copied `.env` that was not changed no longer keeps a finished task's worktree on disk, and on Windows the folder links that pnpm makes are not left behind.
- **Ask Codex to fix it** resolves merge conflicts with one click and without questions: your branch is brought into the task, Codex edits the files, and nothing merges while a conflict is left.
- A finished task's folder that Windows would not delete, because a program had a file in it open, no longer leaves the task stuck.
- Merging works with `merge.ff` set in your git config, and **Restart Codex** clears the error once Codex is back.
- On Windows, a project kept in the repo (`.coordinator/`) opens again, and two windows can no longer start the same task at once.
- The coordinator hears of a card you dismissed, knows which ones still wait for you, and no longer mixes them up.
- The memory keeps itself up to date from the conversation and from finished tasks. Each change can be undone, and changing or removing your own words is always asked first.
- Right-click a task for everything you can do with it. **Mark as done** settles one that waits for you without merging it, and **Archive** puts it away. Both are on the row too when you point at it, and both can be undone.
- While an agent works you see its latest steps, how long it has worked and what it is doing. When it is done, all of that folds into one line, **Worked for 2m 14s**, above its answer.
- Point at a message to copy it or see when it was sent.
- A **Settings** page in the three-dot menu.
- **Themes** for the sidebar, with code colors to match. Each shows in its own colors in the menu. Auto follows VS Code, and high contrast in VS Code always comes first.
- Back always goes to the page you came from, Home and the task list keep your place, and a merge takes you back by itself.
- Pick the model and how hard it thinks for the coordinator, for all tasks, or for one.
- Settings that are gone: `agentCoordinator.threads.model` and `.reasoning` are now `agentCoordinator.tasks.model` and `.reasoning`, and only `removeAfterMerge` is left of the `agentCoordinator.worktrees` settings. Set these again if you had changed them.
- Start a task in one step: say what Codex should do. The task takes its name from that.
- Codex runs in tasks, in a sandbox: it works inside the task's worktree without a question, and asks before it goes outside, uses the network or force-deletes files.
- When Codex is not installed or signed in, the sidebar looks again by itself once you come back to VS Code, or when a `codex` command ends in its terminal.
- A badge and a notification when a task needs you, and a notification when a turn or the coordinator is done while you are not looking.
- Text you typed stays when the sidebar is hidden or a message is refused.
- A calmer, simpler sidebar with one visual system in dark, light and high contrast themes. Long code lines wrap in reviews, and an approval says what Codex wants and why.
- A folder without git, or a window without a folder, offers the button that fixes it.
- A merge that has started says so everywhere and cannot look cancelled, and merged work always reads as merged.
- A merge that fails says why and shows what git or the commit hook printed, stays marked on the task, and can be handed to Codex with one click.
- A repository without a commit says that tasks need one before you write a task.
- Pause and Resume are gone; they only disabled the message box.
- Review a task's changes and merge them into its base branch as a squash or a merge commit. Conflicts stop the merge before the base branch changes.
- The commit message of a merge has the whole task under its name, and you can change it before you merge.
- Reviews highlight code and the words that changed (drawn with [@pierre/diffs](https://diffs.com)). Click a file or a line to open it there in VS Code's diff editor, or open all changes in one editor. Files a task edited open from its log too.
- Home and each task show how full their context is.
- An update that changes what the coordinator can do reaches conversations that already exist: it carries on in a new Codex session that knows what was said. If part of its reply cannot be used, the reply says so.
- Worktree usage in the task list and a Clean Up Worktrees page. A copy without changes is removed by itself.
- An "Agent Coordinator" output channel (**Agent Coordinator: Show Logs**).
- Every VS Code window on one repository, including one on a subfolder or a worktree, shares one project. A task working in one window shows as running in the others, which leave it alone. The project moves from per-workspace storage to a folder per repository; it is copied over the first time.
- Merge checks uncommitted work for conflicts before committing any of it, and names untracked files in the main folder that would block the merge.
- A window opened on a linked worktree starts new tasks from that worktree's branch, and Merge brings them back into that worktree. A window on a task's own worktree starts tasks from the main folder.
- Switching storage warns that other windows on the repository keep the old location until switched too, and waits while a task works in another window.
- A WSL window and a Windows window on one repository no longer mistake each other's running turns for stopped ones.

## 0.1.0

- Project memory: a Markdown memory page with per-section edit history, in-place editing, and coordinator suggestions shown as diffs you accept or dismiss.
- Threads: create, rename, pause, archive, restore and discard threads, each in its own git worktree and branch. Worktrees go in a folder next to the repository (`../my-app.worktrees`), or where `agentCoordinator.worktreesFolder` says.
- Storage: extension storage by default, or `.coordinator/` in the repo, with a command to switch.
- Sidebar with Chat, Threads and Memory tabs.
- Runs only in trusted workspaces, since it runs git in the folder.

## 0.0.2

- Reword the placeholder README and sidebar text.

## 0.0.1

- Placeholder release: an Agent Coordinator sidebar that says what is coming. No features yet.
