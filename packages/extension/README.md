# Agent Coordinator

**Preview.** Agent Coordinator gives any repository a project coordinator for the coding agents you already use. Run Codex in threads, each in its own git worktree, review what it changed and merge it when you're happy. The coordinator chat comes next.

## What works today

- **Project memory** as plain Markdown: goals, decisions, conventions and open questions. Edit sections in the sidebar or open `memory.md` in the editor. Each section shows who last edited it.
- **Your edits are safe.** When the coordinator wants to change a section you edited, it suggests the change as a diff for you to accept or dismiss. It never overwrites it.
- **Threads**, each in its own git worktree on its own branch (`ac/<name>`), so parallel work never collides. Worktrees go in a folder next to the repository (`../my-app.worktrees`), or wherever `agentCoordinator.worktreesFolder` says. Create, rename, pause, archive, restore or discard them, and open a thread's worktree in a new window or a terminal.
- **Codex in threads.** Send a message and watch the reply stream in. Commands Codex wants to run wait for your Allow or Deny; edits inside the thread's worktree go ahead. Each thread shows its token use. Point `agentCoordinator.codex.path` at Codex if it isn't on your PATH.
- **Review and merge.** See the thread's diff, open any file in VS Code's diff editor, then squash or merge it into the branch it started from. Conflicts stop the merge before anything changes.
- **Worktree housekeeping.** The sidebar shows how many worktrees exist and how much space they use. **Clean Up Worktrees…** lists merged, archived and long-idle ones; `agentCoordinator.worktrees.cleanup` can remove them after a merge or after some idle days.
- **Safe cleanup.** Archiving removes a worktree only when it has no uncommitted changes; otherwise it is kept and the thread says why. Only Discard, after you confirm, deletes a worktree and its branch.
- **Many windows, one project.** Every VS Code window on the same repository (a subfolder or a thread's worktree included) shows the same threads. A thread working in one window shows as running in the others, which leave it to that window.
- **Two storage modes.** Private extension storage by default, or `.coordinator/` in the repo so memory travels with the code (event logs stay git-ignored). Switch with **Agent Coordinator: Switch Memory Storage**.

## Coming next

- GitHub Copilot CLI running in threads.
- A coordinator chat that summarizes threads, keeps memory current and suggests where a new ask should go. It never acts without your click.
- A local MCP server so other agents can read memory and post handoffs.

Everything runs locally. There is no hosted backend and no account to create.

## License

MIT
