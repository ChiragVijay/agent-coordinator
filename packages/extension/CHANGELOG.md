# Changelog

## Unreleased

- **When your Codex plan runs out**, tasks pause and go on by themselves once it resets, also after a restart of VS Code. Queued tasks wait instead of failing one by one, and the coordinator answers your last message then too. Each says when that is, and you can have it try at once or not resume by itself.
- **Codex usage** has its own section in Settings: how much of each limit is used and when it resets. The context ring under the message box shows it too.
- **The number on the icon** counts everything that waits for you: tasks that ask for approval, stopped, cannot start, failed to merge or are ready to review, and new messages from the coordinator. Point at it to see which. Opening Home clears the messages, and a task counts until you deal with it.
- **An old Codex:** the sidebar says when your Codex is too old, and which command updates it. Codex 0.151.0 or newer is needed. With some older ones, a task or the coordinator could forget its conversation after a restart.
- **A task that builds on one you discarded** no longer waits for good without a word. It moves to "Needs you" and says which task is gone, and you start it anyway or archive it. The same goes for one you archived before it was merged; restore that one and the wait goes on.
- **Take back** a message that is still queued. It is not sent, and its text goes back into the message box, to change it or send it later.
- **What the coordinator adds** to a queued message just as that task starts is no longer lost. The agent gets it with the message, or as the next one.
- **Several windows:** a task that last ran in another window goes on with an agent that knows that turn, also when the coordinator sends the next message.
- **A queued message** is no longer sent twice when you restart Codex, or stop the task, just as that message is on its way.

## 0.2.0

The first working release. The ones before it were placeholders.

- **Home:** one conversation per project with a coordinator that knows it. It answers questions, starts the tasks a request needs, shows them as live cards and follows up on them. It cannot change your files.
- **Tasks:** each runs Codex, up to 5 at once unless you set another number. More wait in a queue, and one that builds on another starts once that one is merged.
- **Worktrees:** a task that changes code gets its own worktree and branch. New ones can be set up first, with a command such as `pnpm install` and files to copy such as `.env`. A task can also read your folder, or edit it directly.
- **Memory:** goals, decisions, conventions and open questions in plain Markdown, for every task. It keeps itself up to date. You can undo each change, and changing your own words is always asked first.
- **Review and merge:** read a task's changes with highlighted code, open any line in VS Code's diff editor, and merge as a squash or a merge commit. Conflicts stop the merge before your branch changes, and Codex can resolve them with one click.
- **Approvals:** Codex works in a sandbox, and a task that wants to leave it asks you and says why.
- **Codex:** pick the model and how hard it thinks. The sidebar says when Codex is missing or signed out, and notices when it is ready.
- **Themes:** the sidebar follows VS Code, or uses one of eight themes of its own.
- **Several windows:** every VS Code window on one repository shares one project.
- **Storage:** private on your computer, or in `.coordinator/` in the repository.

## 0.0.2

- Reword the placeholder README and sidebar text.

## 0.0.1

- Placeholder release: an Agent Coordinator sidebar that says what is coming. No features yet.
