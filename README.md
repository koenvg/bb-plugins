# BB plugins

Current packages target BB 0.49.0 and SDK 0.6.132. See [compatibility and verification results](BB-0.49-COMPATIBILITY.md).

The [BB 0.46 report](BB-0.46-COMPATIBILITY.md), [BB 0.45 report](BB-0.45-COMPATIBILITY.md), and [MCP BB 0.46 checkpoint](bb-plugin-mcp/VERIFICATION-BBP85-BB046.md) are historical. Pi with subagents has additional [installed acceptance limits](bb-plugin-pi-subagents-provider/COMPATIBILITY.md).

Each directory is a separate BB plugin. GitHub Insight and Tasks Plus were copied from [koenvangeert/bb-plugins-collibra](https://github.com/koenvangeert/bb-plugins-collibra) at commit `178c5c8e8dafa2f8f4f2567e855cbad7bd869836`.

| Plugin            | Directory                                                            |
| ----------------- | -------------------------------------------------------------------- |
| Changes           | [`bb-plugin-changes`](bb-plugin-changes)                             |
| Code Cleanup      | [`bb-plugin-code-cleanup`](bb-plugin-code-cleanup)                   |
| Koen Theme        | [`bb-plugin-codex-inspired`](bb-plugin-codex-inspired)               |
| Codex Quota       | [`bb-plugin-codex-quota`](bb-plugin-codex-quota)                     |
| Compose Chat      | [`bb-plugin-compose-chat`](bb-plugin-compose-chat)                   |
| Threads with PRs  | [`bb-plugin-pr-thread-list`](bb-plugin-pr-thread-list)               |
| GitHub Insight    | [`bb-plugin-github-insight`](bb-plugin-github-insight)               |
| Hidden Subthreads | [`bb-plugin-hidden-subthreads`](bb-plugin-hidden-subthreads)         |
| Tasks Plus        | [`bb-plugin-tasks-plus`](bb-plugin-tasks-plus)                       |
| Live Output       | [`bb-plugin-live-output`](bb-plugin-live-output)                     |
| Markdown Reader   | [`bb-plugin-markdown-reader`](bb-plugin-markdown-reader)             |
| MCP               | [`bb-plugin-mcp`](bb-plugin-mcp)                                     |
| Pi with subagents | [`bb-plugin-pi-subagents-provider`](bb-plugin-pi-subagents-provider) |
| Browser Annotate  | [`bb-plugin-browser-annotate`](bb-plugin-browser-annotate)           |

Install one plugin at a time from Git with `--subdirectory`, for example:

```sh
bb plugin install git:https://github.com/koenvg/bb-plugins.git@main --subdirectory bb-plugin-github-insight
```

For a local checkout, [audit the SDK declarations](#audit-and-align-the-host-sdk) before dependency setup, builds, or installation. Then run `bun install --frozen-lockfile`, followed by `bb plugin build` in the selected directory before `bb plugin install .`. Follow each plugin's README for setup and compatibility details.

Koen Theme is an optional theme, independent of Compose Chat. After its package is published on `main`, install and select it with:

```sh
bb plugin install git:https://github.com/koenvg/bb-plugins.git@main --subdirectory bb-plugin-codex-inspired
bb theme set plugin:codex-inspired:codex-inspired
```

Installation alone does not change your active theme. See its [README](bb-plugin-codex-inspired/README.md) for local development, compatibility, and safe source-path migration.

Tasks Plus replaces BB's bundled Tasks plugin and keeps the `bb tasks` command. Enable only one of these two plugins at a time. Follow the [replacement and data import steps](bb-plugin-tasks-plus/README.md#replace-the-bundled-plugin-with-this-fork) before switching.

Code Cleanup's [default guidance](bb-plugin-code-cleanup/guidance.ts) uses `bb tasks`. It requires one tracker whose `linkedBbProjectId` matches the current BB project. Use the tracker prefix or ID for task commands, never the BB project ID. If the CLI is unavailable or the tracker is missing or ambiguous, report the problem and ask for a linked tracker or the CLI. Do not file cleanup in another tracker. The guidance searches all open-task pages, reuses matches, and records follow-ups without starting cleanup work. Saved custom prompts replace this default.

## Audit and align the host SDK

After a BB upgrade, audit before dependency setup, builds, or plugin installation. Run from the checkout root with the installed BB CLI on `PATH`:

```sh
bun --no-install run sdk:audit
bun --no-install run sdk:audit --all-worktrees
bun --no-install run sdk:audit --package bb-plugin-pi-subagents-provider
```

Audit writes nothing. Its JSON retains checkout path, HEAD, dirty state, package identity, committed and working SDK/runtime declarations, and official `bb plugin types --check` exit/stdout/stderr. Exit 1 means attention is required, not necessarily harmless pin drift. Review the official diagnostic. Other worktrees are report-only. Missing worktrees remain visible as errors. Strict verification blocks on diagnostics, apart from its existing documented provider exception. Daily maintenance retains its separately approved pin-only advisory exception and never rewrites pins.

To review an alignment without changing the checkout or installing dependencies:

```sh
bun --no-install run sdk:align --package bb-plugin-pi-subagents-provider
```

Preview copies complete manifests, tsconfig files, and vendored-type detection inputs outside the checkout, then runs official synchronization there. That command may query npm publication metadata and affect caches. Preview shows SDK/shim declaration changes, reconciles only existing SDK runtime npm aliases, and checks unchanged BB/SDK engine ranges with Bun semver. The root lockfile remains unresolved until apply. Repeat `--package` for exact selected directories.

Only after separate dependency-write approval, apply in the clean checkout you own. Review repository scripts and lifecycle hooks first. Use a new evidence directory outside every worktree:

```sh
bun --no-install run sdk:align --owned-checkout "$PWD" \
  --package bb-plugin-pi-subagents-provider --apply \
  --evidence "$BB_THREAD_STORAGE/sdk-alignment-review"
```

Apply rejects dirty or foreign checkouts and active Git operations. It projects and admits every selection before real writes. It then synchronizes selected manifests, reconciles existing aliases, runs one root `NODE_ENV=development bun install --ignore-scripts`, official postchecks, required local shared prerequisites, selected `check:review`, and official builds. Ordinary initial pin drift does not block the alignment that fixes it. Tests and builds execute repository-owned commands and can have effects. The CLI directly invokes no BB plugin activation, source-switch, configuration, or task command.

For selected packages that declare `bb-app`, apply also checks `node_modules/.bin/bb --version` against the declared pin. It then runs that CLI's `plugin types --check` after the host postchecks. It later builds with both host and package-local CLIs. Package-local commands run from the selected package with `BB_CLI` removed, so host redirection cannot mask a mismatch. Preview lists these stages but does not execute them or require installed package dependencies. A mismatch stops apply with retained diagnostics. The workflow does not update `bb-app` pins automatically.

On failure, inspect JSON stages, retained diagnostics, the partial Git diff, and review evidence. Later stages stay skipped. Resolve the failure manually. The command does not reset, stash, retry, or roll back changes. Bring reviewed alignment changes into another thread's checkout only with its owner's approval. Do not align other sources silently.

Run isolated CLI regressions with `bun --no-install run test:sdk`. They stub BB/Bun executable boundaries in disposable Git workspaces and download no dependencies. Fixture passes are not live installed acceptance.

## BB worktree setup

BB runs the tracked root `.bb-env-setup.sh` when it creates a new managed worktree. The hook requires Bun 1.5.0 or newer on `PATH` (no exact version pin) so built-in `bun lint` and `bun fmt` work across future Bun upgrades. One frozen workspace install prepares the root tools, all plugins, shared Markdown, and `review-ui`. It then builds shared Markdown for its consumers and runs `scripts/setup-git-hooks.sh` to wire local `core.hooksPath` to `.githooks` (`bun install` also runs it via `prepare`). Dependencies stay inside the worktree; Bun can reuse its download cache.

The hook includes dev dependencies even when `NODE_ENV=production`. The repository root `bun.lock` owns every workspace resolution. Missing locks, missing/broken/older-than-1.5.0 Bun executables, and failed installs or builds stop provisioning with a non-zero exit. Repeating setup uses the same lockfile without changing it.

Setup does not install or select Node, download browser binaries, install system tools such as SQLite, run tests, or activate plugins in BB. Those prerequisites still apply to the relevant checks. Existing attached checkouts do not run the hook automatically. The hook must be committed and present on the ref used to create the worktree before automatic setup takes effect.

To prepare an existing checkout, run `bash .bb-env-setup.sh` from the repository root. Test the hook with `bun run test:setup`.

## Root checks, formatting, and linting

Use Bun 1.5+ built-in `bun lint` and `bun fmt` with Ultracite presets for this repository. From the repository root, prepare workspace dependencies and shared Markdown before running checks:

```sh
bash .bb-env-setup.sh
bun run check
```

`bun run check` runs setup tests, installed-workspace checks, browser lifecycle tests, review-runner tests, isolated SDK CLI tests, lint, and formatting checks in order. It reports every check even after a failure. SDK tests never run live audit in CI. The lifecycle tests exercise local fixture servers and process cleanup without Chromium. Run them separately with `bun run test:browser-lifecycle`.

To format files or apply safe lint fixes:

```sh
bun run format
bun run lint:fix
```

`bun run lint` and `bun run format:check` check files without changing them. To check one plugin, run these commands in its directory after installing the root tools. You can also pass a path from the root, for example `bun run lint review-ui`.

`bun run check` also runs `bun run lint:api-contracts`. That check uses types to distinguish SDK file wire values from encoding arguments, BroadcastChannel from Window messaging, and Playwright locators from DOM nodes. Only the five file/rule pairs in `scripts/lint-api-contracts.mjs` use these replacements.

The root `package.json` declares Bun workspaces for `bb-plugin-*`, `packages/*`, and `review-ui`. Each package keeps its dependency declarations and scripts. One root `bun.lock` records their resolved versions and dependency overrides. `bunfig.toml` selects isolated linking so packages resolve their declared dependencies without relying on hoisting. Do not add package-local lockfiles. Bun automatically finds the workspace root when invoked inside a workspace.

The shared [lint config](oxlint.config.ts) extends Ultracite's core and React presets across the repository with correctness errors enabled, loaded natively by `bun lint`. Because Bun 1.5 has no `jsdoc` rules, the config strips `jsdoc` from the Ultracite presets while keeping `ultracite` installed. Progressive migration deferrals and legacy warning overrides have been removed. Only narrow, documented file-level overrides remain for the five `scripts/lint-api-contracts.mjs` replacements (plus the literal `"utf8"` matcher inside `scripts/lint-api-contracts.mjs` itself), the POSIX bitmask and open-flag expressions in `bb-plugin-pi-subagents-provider/src/bridge/subagents/session-model.ts`, the `getSnapshotBeforeUpdate` class component in `bb-plugin-pi-subagents-provider/src/ui/subagents-view.tsx`, the two captionless video players in `bb-plugin-github-insight/ui/pr-markdown.tsx` and `review-ui/video-diff.tsx`, and the focusable WAI-ARIA 1.2 `<hr>` window splitter in `review-ui/resize-handle.tsx`.

The shared [format config](oxfmt.config.ts) extends Ultracite with the existing two-space, double-quote, semicolon, 100-column style, loaded natively by `bun fmt`. Because standalone `oxlint` and `oxfmt` packages are not installed, both config files are intended to be loaded by Bun's built-in `bun lint` and `bun fmt` rather than standalone Node or Oxc editor plugins. It preserves prose wrapping and disables import, Tailwind class, and package-field sorting to avoid a broad reformat. Existing formatting exclusions remain unchanged. `bun lint` covers maintained JavaScript and TypeScript, not CSS or Markdown linting. `bun fmt` still formats supported non-code files. Package tests, framework typechecks, SDK checks, installed-glob checks, browser fixtures, and builds remain separate checks; the presets do not replace them. `bun lint` runs without type-aware linting. Once wired, `.githooks/pre-push` verifies Bun 1.5.0 or newer and runs `format:check`, `lint`, and `check` before pushes.

## Running tests and typechecks

Use Bun (1.5 or newer for lint and format scripts) for installs and package scripts. Keep Node 26.15.1 or newer within Node 26 on `PATH` for Vitest and Node-host bundle checks. Several existing Vitest/jsdom suites and Quota's artifact-reload check do not run correctly under Bun, so these checks retain their supported Node runtime. Each plugin has its own dependencies, test command, and typecheck command. From the repository root, for example:

```sh
bash .bb-env-setup.sh
bun run --cwd bb-plugin-code-cleanup test
bun run --cwd bb-plugin-code-cleanup typecheck
```

Run the validation commands only after setup succeeds, and inspect each command's exit status. Run tests and typecheck separately, not through an `&&` chain, so failed tests do not skip typecheck. A passing typecheck does not cancel a test failure. Tests run once rather than watching for changes.

Use the same commands for another plugin. Tasks Plus also needs the SQLite CLI on `PATH`; check it with `sqlite3 --version`. On Ubuntu, install it with `sudo apt-get update && sudo apt-get install -y sqlite3`. Workspace setup includes GitHub Insight's PR thread-list dependency and Tasks Plus's Quota fixture dependency. Keep the repository layout intact, because review consumers use shared `review-ui` source. These validation commands do not require a BB installation or account credentials.

Typechecking uses each plugin's existing local compiler and configuration. A pass applies only to the configured file set; it does not prove that excluded source or tests were checked.

For Tasks Plus, run `bun install --frozen-lockfile` followed by `bun run lint` in `bb-plugin-tasks-plus`. Its lint command delegates to the root `bun lint` script and shared repository config.

## Browser tests

Vitest remains the main test runner. Compose Chat, Markdown Reader, and Codex Quota also have TypeScript Playwright suites for their local browser fixtures. These replace the Python browser scripts, not the Vitest or script tests.

From the repository root, install each package and Chromium once:

```sh
for plugin in bb-plugin-compose-chat bb-plugin-markdown-reader bb-plugin-codex-quota; do
  bun install --cwd "$plugin" --frozen-lockfile || exit
  (cd "$plugin" && bun --bun run playwright install chromium) || exit
done
bun run test:browser
```

On Linux, use `playwright install --with-deps chromium` to install browser system dependencies too. To run one suite, use `bun run --cwd bb-plugin-markdown-reader test:browser`, for example. The root command runs packages in sequence and stops on the first failure.

Each suite builds or serves current local fixture code and launches its own Chromium. It does not use a signed-in browser, installed BB, real hosts, or billing data. Screenshots are evidence captures, not pixel-baseline comparisons. Reports go to each package's ignored `playwright-report/` and `test-results/` directories; failures retain screenshots and traces. See each package's browser-testing instructions for its coverage and limits.

## GitHub Actions

The [Tests workflow](.github/workflows/tests.yml) runs the plugin matrix on pull requests and pushes to `main`. Each plugin gets a separate Ubuntu job with Bun and Node 26.15.1 or newer within Node 26 for Vitest. Each job runs `bash .bb-env-setup.sh` once, then the plugin's tests and typecheck. CI installs the SQLite CLI for Tasks Plus and runs its lint command.

Each plugin has one combined result. After required setup succeeds, both validation steps run, with tests before typecheck, even if lint or tests fail. Failed setup stops both steps. Missing scripts, missing local compilers, and failed lint, test, or typecheck commands fail the job. Cancellation or the 20-minute timeout can stop unfinished checks.

A failed plugin check does not cancel the other plugin checks. New commits cancel superseded runs for the same pull request or branch. Approved fork pull requests run without repository secrets or write permissions; GitHub may require maintainer approval before they start.

This workflow runs tests and typechecks for all plugins and lint for Tasks Plus. The quality job uses the same workspace setup and runs `bun run check` across the repository. Any failure fails the job. A separate browser matrix installs Chromium with its system dependencies and runs the four Playwright suites. It saves reports, screenshots, and failure traces for seven days when the run is not canceled. Local fixture passes do not prove installed BB integration.

When adding a plugin, give it `bun run test` and `bun run typecheck` scripts and add its directory to the workflow's `matrix.plugin` list. Include any required setup in both validation-step conditions so failed setup cannot start either check.
