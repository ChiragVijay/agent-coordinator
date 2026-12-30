# Agent Coordinator

A project coordinator for [Codex](https://github.com/openai/codex) in VS Code. Say what you want in one chat. It starts the tasks, each in its own git worktree when it changes code, follows up on them, and remembers your project. You review and merge.

![Home, Tasks, a task that asks before it runs a command, and a review, in several themes and with sample data](docs/sidebar.png)

## Get started

1. Install the [Codex CLI](https://github.com/openai/codex) with `npm install -g @openai/codex`, and sign in with `codex login`. It has to be 0.151.0 or newer.
2. Install [Agent Coordinator](https://marketplace.visualstudio.com/items?itemName=chiragvijay.agent-coordinator) in VS Code.
3. Open a git repository with at least one commit, open **Agent Coordinator** in the activity bar, and say what you want done.

It is a preview: it works, and details may still change.

## What it does

- **One chat per project.** The coordinator answers questions itself. For work it starts tasks, and shows each as a live card.
- **Tasks side by side.** Each runs Codex. One that changes code gets its own worktree and branch, so tasks stay out of each other's way.
- **A memory for the project.** Goals, decisions and conventions, in plain Markdown. Every task starts with it.
- **Nothing merges without you.** Read the changes, then squash or merge them. A conflict stops the merge before anything changes.
- **A sandbox.** Tasks work freely in their own worktree, and ask before they go outside it or use the network. The coordinator only reads.

The [store page](packages/extension/README.md) has the full list.

## Read more

- [How it works](docs/how-it-works.md): what the agents may do, where things are kept, and how worktrees are set up.
- [Development](docs/development.md): build it, test it, and [publish a release](docs/development.md#release).
- [Changelog](packages/extension/CHANGELOG.md)

To report a problem or suggest something, [open an issue](https://github.com/ChiragVijay/agent-coordinator/issues).

Agent Coordinator is an independent project, not made or endorsed by OpenAI.

## License

MIT. See [LICENSE](LICENSE).
