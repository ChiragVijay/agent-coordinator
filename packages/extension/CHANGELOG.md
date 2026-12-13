# Changelog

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
