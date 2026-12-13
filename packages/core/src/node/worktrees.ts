import * as path from "node:path";

/**
 * Where thread worktrees live. By default they sit in a folder next to the repository,
 * named after it, so they are easy to find, stay out of the repository's own search and file
 * watching, and keep short paths:
 *
 *   ~/code/agent-coordinator/              the repository
 *   ~/code/agent-coordinator.worktrees/    one folder per thread
 *
 * `setting` is the `agentCoordinator.worktreesFolder` value. Empty means the default; a
 * relative path is resolved from the repository; a leading `~` means the home folder.
 */
export function worktreeRoot(repoRoot: string, setting = "", home = ""): string {
  const value = setting.trim();
  if (!value) return defaultWorktreeRoot(repoRoot);
  if (home && (value === "~" || value.startsWith("~/") || value.startsWith("~\\"))) {
    return path.join(home, value.slice(1));
  }
  return path.resolve(repoRoot, value);
}

/** `<parent>/<repo>.worktrees`, or `<repo>/.worktrees` when the repository is at a drive root. */
export function defaultWorktreeRoot(repoRoot: string): string {
  const parent = path.dirname(repoRoot);
  const name = path.basename(repoRoot);
  return parent === repoRoot || !name ? path.join(repoRoot, ".worktrees") : path.join(parent, `${name}.worktrees`);
}

/**
 * A short way to show `target` to a person: relative to the repository when it is close by
 * (`../agent-coordinator.worktrees`), else under `~` when it is in the home folder, else the
 * full path. Always uses the platform's separator, so it can be copied as is.
 */
export function displayPath(target: string, opts: { repoRoot: string; home?: string }): string {
  const fromRepo = path.relative(opts.repoRoot, target);
  if (fromRepo === "") return ".";
  if (!path.isAbsolute(fromRepo) && countUps(fromRepo) <= 1) return fromRepo;
  if (opts.home) {
    const fromHome = path.relative(opts.home, target);
    if (fromHome === "") return "~";
    if (!path.isAbsolute(fromHome) && countUps(fromHome) === 0) return `~${path.sep}${fromHome}`;
  }
  return target;
}

function countUps(relative: string): number {
  return relative.split(path.sep).filter((part) => part === "..").length;
}
