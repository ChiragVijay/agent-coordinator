# Development

Requires Node 22+ and pnpm 10.

```sh
pnpm install
pnpm build        # webview (Vite) then extension (esbuild)
pnpm typecheck
pnpm lint
pnpm test         # Vitest: core (real git in temp folders), the Codex adapter, and every sidebar screen in a small DOM
pnpm package      # writes agent-coordinator.vsix at the repo root
```

`pnpm --filter @agent-coordinator/webview dev` serves the sidebar in a browser with sample data. The URL parameters for each screen and state are listed at the top of `packages/webview/src/devHost.ts`. The picture in both READMEs, `docs/sidebar.png`, shows these pages. The extension's icon, `packages/extension/media/icon.png`, is `assets/logo/icon.svg` drawn at 256 px.

`pnpm --filter agent-coordinator test:vscode` runs the tests inside a real VS Code; set `AC_VSCODE` to the executable of an installed one to skip the download. In CI the download is a step of its own, which tries again when it fails. Set `AC_CODEX` to a `codex` executable and `pnpm test` also checks the adapter against the real Codex, with a scripted model and no account. The oldest Codex that the extension accepts is `MIN_VERSION` in `packages/adapters/codex/src/detect.ts`. Before you call something new in Codex, try the oldest one this way too. Before 0.179.0 one check fails there: Codex does not report a command that its sandbox stopped at once.

To try it, open the repo in VS Code and run the extension with **Run Extension** (F5), or install the `.vsix` with **Extensions: Install from VSIX...**.

## Layout

```
packages/
  extension/   VS Code extension host code (bundled with esbuild); also the published package
  webview/     React + Vite UI rendered inside the sidebar webview
  core/        Editor-agnostic logic: schemas and protocol (browser-safe), store, memory and threads (core/node)
  adapters/    One package per agent: codex/ (Codex app-server over stdio)
```

## Release

Open **Actions**, pick **Publish**, press **Run workflow** and choose how to raise the version:

| Choice | From 0.2.0 it publishes |
| --- | --- |
| `patch` | 0.2.1 |
| `minor` | 0.3.0 |
| `major` | 1.0.0 |
| `current` | 0.2.0, the version in `packages/extension/package.json`. For the first release |

It runs all the checks on Ubuntu, publishes to the Visual Studio Marketplace, and then puts the version on `main`: in `package.json`, over what was **Unreleased** in the changelog, and as a tag such as `v0.2.0`. A choice that would skip a version or publish one twice stops in the first minutes. **Only try it** does everything but publish.

It does not check Windows and macOS, so run **CI** from the same page first. That checks all three. GitHub is often short of Macs, so its macOS part can wait long or be cancelled.

Write what is new under `## Unreleased` at the top of `packages/extension/CHANGELOG.md`; add that heading again after a release. Do not merge into `main` while a run is going: it stops before it publishes if `main` has changed.

When a run fails, the error at its top says whether to use **Re-run failed jobs** or to start a new run. If a check failed because the code needs a fix, merge the fix and start a new run.

If a version is published but a re-run cannot record it on `main`, do it by hand. This is for a `patch` that published 0.2.1, with the commit that the run started from:

```sh
git fetch --tags && git checkout <commit>
node scripts/release.mjs patch
git commit -am "Release 0.2.1" && git tag v0.2.1
git checkout main && git pull && git merge v0.2.1
git push origin main v0.2.1
```

Before the first run, once:

1. Keep the repository public. The store page loads its picture from `main`, its links lead to the repository, and GitHub's free plan has the next step for public repositories only.
2. In the repository's **Settings > Environments**, make an environment named `release`. Under **Deployment branches**, pick **Selected branches and tags** and add a rule for the branch `main`. Then nothing can be published from another branch.
3. On the Marketplace's [publisher page](https://marketplace.visualstudio.com/manage), open the publisher `chiragvijay`, then **Trusted Publishing** and **Create**. Policy name: anything, such as `Publish`. Repository owner `ChiragVijay`, repository `agent-coordinator`, workflow `publish.yml`, environment `release`. There is no token to store.
4. Run **Publish** with `current`.

Open VSX is off unless it is ticked. It only accepts a trusted publisher for an extension that already exists, so its very first release is by hand: download the `release` package from a Publish run, run `npx ovsx publish agent-coordinator.vsix -p <token>`, register the trusted publisher, then delete the token.
