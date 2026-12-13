# Agent Coordinator

**Preview.** Agent Coordinator gives any repository a project coordinator for the coding agents you already use. This release has project memory and threads; running agents inside threads and the coordinator chat come next.

## What works today

- **Project memory** as plain Markdown: goals, decisions, conventions and open questions. Edit sections in the sidebar or open `memory.md` in the editor. Each section shows who last edited it.
- **Your edits are safe.** When the coordinator wants to change a section you edited, it suggests the change as a diff for you to accept or dismiss. It never overwrites it.
- **Threads**, each in its own git worktree on its own branch (`ac/<name>`), so parallel work never collides. Worktrees go in a folder next to the repository (`../my-app.worktrees`), or wherever `agentCoordinator.worktreesFolder` says. Create, rename, pause, archive, restore or discard them, and open a thread's worktree in a new window or a terminal.
- **Safe cleanup.** Archiving removes a worktree only when it has no uncommitted changes; otherwise it is kept and the thread says why. Only Discard, after you confirm, deletes a worktree and its branch.
- **Two storage modes.** Private extension storage by default, or `.coordinator/` in the repo so memory travels with the code (event logs stay git-ignored). Switch with **Agent Coordinator: Switch Memory Storage**.

## Coming next

- Codex and GitHub Copilot CLI running in threads, with approvals for every command.
- A coordinator chat that summarizes threads, keeps memory current and suggests where a new ask should go. It never acts without your click.
- A local MCP server so other agents can read memory and post handoffs.

Everything runs locally. There is no hosted backend and no account to create.

## License

MIT
