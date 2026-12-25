# Changelog

## Unreleased

- Chat with a project coordinator. It reads your repository, knows the project memory and every thread, and suggests threads to start. It cannot change files, and nothing starts until you click.
- The coordinator keeps the project memory current, and asks before changing a section you wrote. Every thread starts with that memory.
- Start a thread in one step: say what Codex should do. The thread takes its name from that.
- Codex runs in threads, in a sandbox: it works inside the thread's worktree without a question, and asks before it goes outside, uses the network or force-deletes files.
- A badge and a notification when a thread needs you, and a notification when a turn or the coordinator is done while you are not looking.
- Text you typed stays when the sidebar is hidden or a message is refused.
- A calmer, simpler sidebar with one visual system in dark, light and high contrast themes. Long code lines wrap in reviews, and an approval says what Codex wants and why.
- **New chat** can be undone: the empty chat offers the previous one until you ask something.
- A folder without git, or a window without a folder, offers the button that fixes it.
- A merge that has started says so everywhere and cannot look cancelled, and merged work always reads as merged.
- A merge that fails says why and shows what git or the commit hook printed, stays marked on the thread, and can be handed to Codex with one click.
- A repository without a commit says that threads need one before you write a task.
- Pause and Resume are gone; they only disabled the message box.
- Review a thread's changes and merge them into its base branch as a squash or a merge commit. Conflicts stop the merge before the base branch changes.
- Reviews highlight code and the words that changed (drawn with [@pierre/diffs](https://diffs.com)). Click a file or a line to open it there in VS Code's diff editor, or open all changes in one editor. Files a thread edited open from its log too.
- Each thread shows how full its conversation is.
- Worktree usage in the thread list, a Clean Up Worktrees page, a warning past a number or size of worktrees, and an optional automatic cleanup after merge or idle days.
- An "Agent Coordinator" output channel (**Agent Coordinator: Show Logs**).
- Every VS Code window on one repository, including one on a subfolder or a worktree, shares one project. A thread working in one window shows as running in the others, which leave it alone. The project moves from per-workspace storage to a folder per repository; it is copied over the first time.
- Merge checks uncommitted work for conflicts before committing any of it, and names untracked files in the main folder that would block the merge.
- A window opened on a linked worktree starts new threads from that worktree's branch, and Merge brings them back into that worktree. A window on a thread's own worktree starts threads from the main folder.
- Switching storage warns that other windows on the repository keep the old location until switched too, and waits while a thread works in another window.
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
