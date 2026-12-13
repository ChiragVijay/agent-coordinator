# Changelog

## Unreleased

- Codex runs in threads: messages stream in, commands wait for Allow or Deny, edits inside the worktree go ahead, and errors offer Restart session and Open logs.
- The New thread form shows whether each agent is installed and signed in, with the command that fixes it.
- Review a thread's changes and merge them into its base branch as a squash or a merge commit. Conflicts stop the merge before the base branch changes.
- Token use per thread: context used, this turn and the whole thread.
- Worktree usage in the thread list, a Clean Up Worktrees page, limits on worktree count and size, and an optional automatic cleanup after merge or idle days.
- An "Agent Coordinator" output channel (**Agent Coordinator: Show Logs**).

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
