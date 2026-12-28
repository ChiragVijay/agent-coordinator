# Agent Coordinator

**Preview.** Agent Coordinator gives any repository a project coordinator for Codex. Say what you want, and it starts the tasks, follows up on them and tells you what is ready. You review and merge.

![Home, the task list, a task that asks before it runs a command, and a review, with sample data](https://raw.githubusercontent.com/ChiragVijay/agent-coordinator/main/docs/sidebar.png)

## Get started

1. Install the Codex CLI with `npm install -g @openai/codex`. Then run `codex login` to sign in with a ChatGPT plan that includes Codex. For an OpenAI API key, `codex login --help` shows the way.
2. Open a folder that is a git repository, and trust it when VS Code asks. For a folder without git, the sidebar has a button. Tasks need a first commit to start from.
3. Open **Agent Coordinator** in the activity bar and say what you want done.

If Codex is not installed or signed in yet, the sidebar says what to run, and notices when you are back. If it still says that Codex is missing after you installed it, restart VS Code.

## What works today

- **Home**, one conversation with a coordinator that knows your project. It reads your repository, the project memory and every task. Ask a question and it answers. Ask for work and it starts the tasks, shows each as a live card, and takes the next step when one is done. It cannot change your files itself, and nothing is merged without you.
- **Tasks** that run Codex side by side. The coordinator keeps to 5 at once unless you say otherwise, and the rest wait in a queue. Start one yourself with **+**, or open any task to talk to it directly. Right-click one to mark it as done or archive it.
- **A worktree only when it is needed.** A task that changes code gets its own git worktree and branch (`ac/<name>`), so parallel work never collides. One that only looks reads your folder and cannot change it. For a quick edit, pick **My folder**.
- **Worktrees that are ready to work in.** Give a command such as `pnpm install` and files to copy such as `.env` in **Settings**, or say yes when it is offered before your first task. Each new worktree gets both before Codex starts. If that fails, the task waits for you to try again or start anyway.
- **Memory that keeps itself up to date**, as plain Markdown: goals, decisions, conventions and open questions. Every task starts with it. Each change shows on Home with **Undo**, and the coordinator asks before it changes or removes something you wrote.
- **Codex in a sandbox.** It runs commands and edits files inside the task's worktree on its own, and asks you before it changes anything outside, uses the network or force-deletes files. A badge and a notification tell you when a task needs you. Point `agentCoordinator.codex.path` at Codex if it isn't on your PATH.
- **Your choice of model** and how hard it thinks, for the coordinator, for all tasks, or for one.
- **Review and merge.** See a task's changes, click any file or line to open it in VS Code's diff editor, then squash or merge them into the branch it started from. Conflicts stop the merge before anything changes, and one click has Codex resolve them.
- **Safe cleanup.** Worktrees are removed when you merge or archive a task, or from **Clean Up Worktrees…**. One with uncommitted changes is kept, and the task says why. Only Discard, after you confirm, deletes work.
- **Themes** for the sidebar: Auto follows VS Code, or pick Light, Paper, Dark, Midnight, Nord, Dracula, Catppuccin or Solarized.
- **Settings** in the three-dot menu: theme, models, how much the coordinator does by itself, tasks at once, memory and worktrees.
- **Many windows, one project.** Every VS Code window on the same repository (a subfolder or a task's worktree included) shows the same tasks. A task working in one window shows as running in the others, which leave it to that window.
- **Two storage modes.** Private extension storage by default, or `.coordinator/` in the repo so memory travels with the code (event logs stay git-ignored). Switch on the Settings page.

Agent Coordinator runs on your computer. It has no server of its own and no account to create. Codex sends its work to OpenAI, or to the model provider you set in Codex.

This is an independent project. It is not made or endorsed by OpenAI.

## License

MIT
