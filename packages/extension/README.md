# Agent Coordinator

**Preview.** Agent Coordinator gives any repository a project coordinator for the coding agents you already use. Say what you want in the chat, start threads with a click, review what Codex changed and merge it when you're happy.

## What works today

- **A coordinator chat** that knows the project. It reads your repository, the project memory and every thread, tells you where things stand, and suggests threads to start. It cannot change your files, and nothing starts until you click.
- **Project memory** that every chat and thread starts with, as plain Markdown: goals, decisions, conventions and open questions. Edit sections in the sidebar or open `memory.md` in the editor. Each section shows who last edited it.
- **Your edits are safe.** When the coordinator wants to change a section you edited, it suggests the change as a diff for you to accept or dismiss. It never overwrites it.
- **Threads**, each in its own git worktree on its own branch (`ac/<name>`), so parallel work never collides. Worktrees go in a folder next to the repository (`../my-app.worktrees`), or wherever `agentCoordinator.worktreesFolder` says. Say what you want done and press Enter to start one. Rename, archive, restore or discard it later, and open a thread's worktree in a new window or a terminal.
- **Codex in threads.** Send a message and watch the reply stream in. Codex works in a sandbox: it runs commands and edits files inside the thread's worktree on its own, and asks you before it goes outside, uses the network or force-deletes files. A badge and a notification tell you when a thread needs you. Point `agentCoordinator.codex.path` at Codex if it isn't on your PATH.
- **Review and merge.** See the thread's diff, click any file or line to open it in VS Code's diff editor, then squash or merge it into the branch it started from. Conflicts stop the merge before anything changes.
- **Worktree housekeeping.** The sidebar shows how many worktrees exist and how much space they use. **Clean Up Worktrees…** lists merged, archived and long-idle ones; `agentCoordinator.worktrees.cleanup` can remove them after a merge or after some idle days.
- **Safe cleanup.** Archiving removes a worktree only when it has no uncommitted changes; otherwise it is kept and the thread says why. Only Discard, after you confirm, deletes a worktree and its branch.
- **Many windows, one project.** Every VS Code window on the same repository (a subfolder or a thread's worktree included) shows the same threads. A thread working in one window shows as running in the others, which leave it to that window.
- **Two storage modes.** Private extension storage by default, or `.coordinator/` in the repo so memory travels with the code (event logs stay git-ignored). Switch with **Agent Coordinator: Switch Memory Storage**.

## Coming next

- GitHub Copilot CLI running in threads.
- A local MCP server so other agents can read the project memory.

Everything runs locally. There is no hosted backend and no account to create.

## License

MIT
