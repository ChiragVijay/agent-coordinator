# Agent Coordinator

A project coordinator for Codex. Say what you want in one chat. It starts the tasks, follows up on them and tells you what is ready. You review and merge.

![Home, the task list, a task that asks before it runs a command, and a review, with sample data](https://raw.githubusercontent.com/ChiragVijay/agent-coordinator/main/docs/sidebar.png)

## Get started

1. Install the Codex CLI with `npm install -g @openai/codex`. Then run `codex login` to sign in with a ChatGPT plan that includes Codex. For an OpenAI API key, `codex login --help` shows the way. Codex 0.151.0 or newer is needed.
2. Open a folder that is a git repository, and trust it when VS Code asks. In a folder without git, the sidebar has a button that sets it up. Tasks need a first commit to start from.
3. Open **Agent Coordinator** in the activity bar and say what you want done.

If Codex is not installed, too old or not signed in yet, the sidebar says what to run, and notices when you are back. If it still says that Codex is missing after you installed it, restart VS Code, or put the full path to Codex in the setting `agentCoordinator.codex.path`.

## What you get

**A coordinator that knows your project**

- **One chat:** ask a question and it answers. Ask for work and it starts the tasks, shows each as a live card, and takes the next step when one is done. It cannot change your files itself.
- **A project memory:** goals, decisions, conventions and open questions, in plain Markdown. It keeps itself up to date and every task starts with it. You can undo each change, and it asks before it changes your own words.

**Tasks that stay out of each other's way**

- **Their own worktree:** a task that changes code gets its own git worktree and branch. One that only looks reads your folder and cannot change it. For a quick edit, pick **My folder**.
- **Ready to work in:** give a command such as `pnpm install` and files to copy such as `.env`, and each new worktree gets both before Codex starts.
- **Side by side:** the coordinator keeps to 5 tasks at once unless you say otherwise, and the rest wait in a queue. Start one yourself with **+**, or open any task to talk to it.
- **When your plan runs out:** tasks pause and go on by themselves once your Codex plan resets. Settings shows how much of it is used.

**You decide**

- **Sandboxed:** Codex works freely inside the task's worktree, and asks you before it changes anything outside, uses the network or force-deletes files. A notification tells you when it asks.
- **What waits for you:** the number on the sidebar's icon counts the tasks that need you and the coordinator's new messages. Point at it to see which.
- **Review and merge:** click any file or line to open it in VS Code's diff editor, then squash or merge into the branch the task started from. A conflict stops the merge before anything changes, and one click has Codex resolve it.
- **Safe cleanup:** a task's worktree goes when you merge or archive the task. One with uncommitted changes is kept when you archive, and the task says why. Only Discard, after you confirm, deletes work.

**Made to fit**

- **Models:** pick one and how hard it thinks, for the coordinator, for all tasks, or for one.
- **Themes:** follow VS Code, or pick Light, Paper, Dark, Midnight, Nord, Dracula, Catppuccin or Solarized.
- **Many windows:** every VS Code window on the same repository shows the same tasks.
- **Storage:** private on your computer, or in `.coordinator/` in the repository, so the memory travels with the code.

Themes, models, storage, tasks at once and the worktree setup are under **Settings** in the sidebar's three-dot menu.

## Your code and your data

Agent Coordinator runs on your computer. It has no server of its own and no account to create. Codex sends its work to OpenAI, or to the model provider you set in Codex. [How it works](https://github.com/ChiragVijay/agent-coordinator/blob/main/docs/how-it-works.md) says what the agents may do and where things are kept.

This is a preview, so details may still change. To report a problem, [open an issue](https://github.com/ChiragVijay/agent-coordinator/issues).

Agent Coordinator is an independent project, not made or endorsed by OpenAI.

## License

MIT
