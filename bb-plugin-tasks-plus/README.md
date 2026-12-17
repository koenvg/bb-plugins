# Tasks

Tasks is a Linear-style tracker inside bb for planning work, delegating it to
agents, and keeping the task record connected to the threads doing the work.
It provides projects and folders, task keys, statuses and priorities, labels,
subtasks, attachments, agent presets, and a full CLI.

The package targets BB >=0.48 and SDK >=0.6.94 <0.7, with development declarations pinned to 0.6.104 for BB 0.48.1. Presets support provider-defined service-tier ids. Migration 11 preserves saved presets and removes the old default/fast database constraint. See [the compatibility report](../BB-0.45-COMPATIBILITY.md) for tests and deployment limits.

Task comments are removed by migration 12. Read [the upgrade and rollback procedure](COMMENT-REMOVAL-UPGRADE.md) before enabling this build against existing data.

## Development checks

Use Bun 1.4.4 with the committed lockfiles, and Node `>=26.15.1 <27` for Vitest. Install repository
lint/format tooling with `bun install --frozen-lockfile` at the root. Then run from this directory:

Verify the local shared package before consumer checks. From the repository root, run:

```sh
cd packages/markdown-document
bun install --frozen-lockfile
bun run build
bun run test
bun run typecheck
cd ../../bb-plugin-tasks-plus
bun install --cwd ../bb-plugin-codex-quota --frozen-lockfile
```

The Quota dependency supplies the existing Tasks navigation fixture. The shared package is a build-time dependency, not an installed-plugin dependency. Tasks bundles its compiled code and CSS. The approved development workflow uses frozen Bun installs instead of the older plan's npm ci.
The dependency exports source ESM/TSX and CSS so BB can compile it on a clean checkout without a pre-build hook. Its separate build verifies emitted ESM, declarations and CSS. Both production consumers use that source, but keep independent loading and destination policies. See [BBP-57 validation](../verification/BBP-57/report.md) for fresh independent build and matched report checks.
The frozen Tasks install also installs the official `bb-app@0.48.1` build CLI locally. Its lockfile records the npm tarball integrity. This release ships SDK 0.6.104. The [official CI guide](https://github.com/get-bb/bb/blob/4c87fdec7b7effc022ff2ee31ec95c0a09c9ee62/plugins/bb-guide/skills/bb-plugin-authoring/references/quickstart.md) supports `bb plugin build` without a running server. Use the local CLI and a temporary `BB_DATA_DIR` for build-tool downloads, not the desktop application's global CLI or user data. Installing development dependencies does not install or enable the Tasks plugin.
The subshell below clears host CLI redirection and uses private build data without changing your parent shell.

```sh
bun install --frozen-lockfile
bun run typecheck --version
bun run typecheck
bun run test
bun run lint
bun run format:check
(
  set -e
  unset BB_CLI BB_CLI_REEXEC BB_SERVER_URL
  export BB_DATA_DIR="$(mktemp -d)"
  test "$(node_modules/.bin/bb --version)" = "0.48.1"
  node_modules/.bin/bb plugin types . --check
  bun run build
)
EVIDENCE="$(mktemp -d "${TMPDIR:-/tmp}/tasks-browser.XXXXXX")"
bun run test:browser \
  --config ../.pi/skills/verify-bb-plugins/references/tasks-playwright.config.ts \
  --trace on --output "$EVIDENCE/results"
```

Tasks Plus selects `BB_PLAYWRIGHT_RUNTIME=node` in `test:browser` so its database-backed Playwright tests can load `better-sqlite3`. The launcher and preview still use Bun. The shared runner defaults to Bun when this variable is unset, accepts only `bun` or `node`, and rejects other values before fixture launch.

The browser script starts this checkout on an OS-assigned loopback port with a private Vite cache. Playwright requires the runner's origin handoff and does not reuse another listener. Cross-origin fixture URLs use `localhost` on that same owned port. Teardown stops only the run's process groups. The default run leaves `verification/BBP-53` unchanged. The config above adds Playwright screenshots to the private output directory.

To recapture the BBP-53 preview screenshots and geometry JSON, opt in and use a fresh output directory outside the checkout:

```sh
EVIDENCE="$(mktemp -d "${TMPDIR:-/tmp}/tasks-recapture.XXXXXX")"
BBP53_CAPTURE_PHASE=final bun run test:browser preview.spec.ts \
  --grep 'generic real overlay' --output "$EVIDENCE/results"
```

Playwright puts each viewport's PNG and JSON in its own test results folder.

Typecheck uses TypeScript **7.0.2**, the stable npm release selected for BBP-127.
The `typescript-7` dependency is pinned to `npm:typescript@7.0.2`. The script runs
its published executable through Bun at `./node_modules/typescript-7/bin/tsc`.
It does not use `node_modules/.bin/tsc`, a global compiler, or a downloaded fallback.
The package selects its native compiler for the host platform. Keep optional
dependencies enabled during `bun install --frozen-lockfile` so that compiler is installed.

The TypeScript 6 alias remains until its removal is approved. Its transitive
`@typescript/old` dependency and TypeScript 7 both export `tsc`. The explicit path
keeps that shared binary name from changing this check's compiler. Compiler
selection does not change typecheck coverage or CI wiring.

## Orchestrator removal

BB Orchestrator is no longer available. Its commands, RPCs, report tools,
approval UI, and bundled skill have been removed. Use ordinary Tasks commands
for manual worker starts and linked work-thread reporting.

Existing migration versions, historical records and worker links
remain intact for upgrade safety. Loading or reloading Tasks does not replay
old Orchestrator work. Removal does not stop native workers or cancel input
that BB already accepted.

## Install

Install Tasks from the official plugins that BB includes:

```sh
bb plugin install tasks
```

The plugin adds the Tasks sidebar panel, the `bb tasks` command, and an agent
skill that teaches workers how to report progress back to tasks.

### Replace the bundled plugin with this fork

This fork has the plugin id `tasks-plus` and keeps the `bb tasks` command.
Only one of the two plugins can be enabled at a time.

1. Back up the bundled data:
   `cp -R ~/.bb/plugins/tasks ~/.bb/plugins/tasks.backup-$(date +%F)`
2. From this repository's root, install the fork, then keep it disabled:
   `cd packages/markdown-document && bun install --frozen-lockfile && bun run build && cd ../../bb-plugin-tasks-plus && bun install --frozen-lockfile && bb plugin build && bb plugin install . --yes && cd ..`,
   then `bb plugin disable tasks-plus`.
3. Disable the bundled plugin: `bb plugin disable tasks`. Do not use
   `bb plugin remove tasks`.
4. Copy the data: `bb-plugin-tasks-plus/scripts/import-bundled-data.sh --from
~/.bb/plugins/tasks.backup-<date>`. The script stops if the fork already
   has tasks. Set `BB_DATA_DIR` if bb does not use `~/.bb`.
5. Enable the fork: `bb plugin enable tasks-plus`. Check `bb tasks list` and
   the Tasks panel.

Rollback:

1. `bb plugin disable tasks-plus` (or `bb plugin remove tasks-plus`).
2. `bb plugin enable tasks`.

The import does not change `~/.bb/plugins/tasks/`. If that folder is damaged,
restore it from the backup. Changes made in the fork do not go back to the
bundled plugin.

The import rewrites attachment download links in copied task descriptions
to `tasks-plus` routes. It leaves the bundled database unchanged.

## Quick start

After installing this fork using the steps above, use the `bb tasks` CLI to
create a tracker project. Link it to the bb project where delegated agents
will run:

```sh
bb tasks project create \
  --name "Product" \
  --prefix PROD \
  --link-bb-project proj_your_bb_project

bb tasks create \
  --project PROD \
  --title "Ship task delegation" \
  --description "Implement the flow and run focused validation." \
  --priority high

bb tasks list --project PROD
bb tasks show PROD-1
bb tasks preset list
bb tasks delegate PROD-1 --preset "GPT-5.6 · high"
```

When the CLI runs inside a linked bb project, `create` and `list` infer the
tracker project, so `--project` can be omitted. Task keys are case-insensitive
at the CLI boundary. You can also delegate from a task's **Delegate** menu,
choose or create presets under **Manage → Presets**, and type `@` in the bb
composer to send a task mention to an agent.

Task descriptions hold requirements and current state. Linked work threads hold discussion, outcome reports and questions. There is no task Activity section or notification control.

## Task-created webhooks

In BB, open **Settings → Tasks → Webhooks**. Add a trusted HTTPS receiver and
choose one tracker or **All trackers**. Enter an `Authorization` header only if
the receiver requires it. You can add an optional display name. The saved list
shows the name or **Unnamed webhook**, the scope, the webhook ID, and whether a
header is set. It does not show saved URLs or header values.

**Rename** changes only the display name. It does not send a delivery.
**Send test** sends a sample event without creating a task. **Delete** asks you
to confirm the scope and webhook ID before it removes the endpoint.

The masked **Webhook configuration (managed by Tasks)** field shows whether
configuration is stored. It rejects edits. Use the form or the Tasks webhook
commands below to change endpoints.

If the saved document is invalid, Tasks blocks add, rename, test, and delete. An
administrator who intends to discard the entire configuration can run
`bb plugin config <plugin-id> unset taskWebhooks` before adding endpoints again.
This BB admin override bypasses Tasks' write queue. Do not run it while
anyone is changing webhook settings.

`bb tasks webhook create --config-file <file>` registers a global endpoint. Add
`--project PROD` to limit it to a tracker prefix or ID. Thread and BB project
context never narrow the default. Global endpoints and matching tracker endpoints
both receive each successful task creation from CLI, UI, RPC, and demo seeding.
Updates and failed or rolled-back creations do not emit events.

Create a private regular UTF-8 JSON file, preferably with mode `0600`:

```json
{
  "url": "https://receiver.example/tasks",
  "name": "Release alerts",
  "authorization": "Bearer replace-in-your-private-file"
}
```

`authorization` is optional and is sent exactly as configured. Keep both URL
query tokens and Authorization out of shell arguments and source control. Relative
file paths use the invoking CLI's working directory. `--machine` selects the
machine that owns the file, following the existing file-command convention.
Stdin and process-device paths are not supported.

`name` is optional. Tasks trims surrounding whitespace and accepts up to 80
characters after trimming. A blank name is the same as no name. Duplicate names
are allowed, so use the webhook ID for commands. Do not put URLs or credentials
in names. They appear in settings and CLI results.

```sh
bb tasks webhook create --config-file "$HOME/task-webhook.json" --json
bb tasks webhook create --config-file "$HOME/task-webhook.json" --project PROD --json
bb tasks webhook list --json
bb tasks webhook rename wh_replace_with_listed_id --name "Release digest" --json
bb tasks webhook rename wh_replace_with_listed_id --name "" --json
bb tasks webhook test wh_replace_with_listed_id --json
bb tasks webhook delete wh_replace_with_listed_id --json
```

Management results contain only endpoint IDs, optional names, scopes, and
`hasAuthorization`. Unnamed endpoints omit the `name` field.
Delivery results add controlled outcome codes, attempt counts, and HTTP status
when available. They never contain URLs, credentials, receiver bodies, or raw
errors. `test` sends a synthetic `WEBHOOK-0` event with `test: true` and title
`Webhook test sample`. It creates no task. A completed test command exits zero;
check `outcome.code` for `delivered` or a safe failure code.

Creation POST bodies contain `event: "task.created"`, `key`, `project`, `title`,
and `createdAt`. `project` is the tracker prefix at creation, not its ID.
Receivers must tolerate retries of the same event. Redirects are never followed.
HTTP and HTTPS are accepted, including loopback for testing. Use HTTPS for remote
receivers, especially with Authorization. Endpoint management grants outbound
access from the BB server, including its private network. Configure only trusted
receivers.

The plugin stores one versioned endpoint document in an SDK secret string setting,
not SQLite. It serializes configuration mutations within one plugin load. There
is no cross-process compare-and-swap guarantee. Invalid stored configuration
blocks management and disables new deliveries without exposing its contents.
Configuration changes affect newly admitted jobs, not jobs already queued.

**Downgrade:** This version can read existing unnamed version 1 endpoints
without a migration. An older Tasks version rejects the entire document if any
endpoint has a `name` field. This blocks webhook management and stops new
deliveries for all endpoints, including unnamed ones. Before downgrading, clear
every name using **Rename** or `webhook rename --name ""` and confirm that
`webhook list --json` no longer contains any `name` fields. Clearing a name
preserves the endpoint ID, scope, URL, and Authorization.

Limits are 32 endpoints, 64 KiB for the stored document, 8 KiB per input file,
2,048 URL bytes, and 4,096 printable ASCII Authorization characters without edge
whitespace. URLs cannot contain userinfo, fragments, whitespace, or controls.
Unknown input fields are rejected.

Delivery is best effort and never awaited by task creation. At most 128 jobs and
512 KiB of payload plus endpoint bytes can be pending, including active jobs.
Four requests run concurrently. Each attempt times out after two seconds. Network
errors, timeouts, HTTP 408, 429, and 5xx retry twice after 100 and 300 milliseconds.
Other HTTP failures do not retry. Every job expires eight seconds after admission,
including queue time. Overflow drops the new delivery and logs a safe failure.
Unload aborts requests, cancels timers, and drops jobs without draining. Restarts
can lose jobs, and retries can duplicate delivery. There is no durable outbox or
exactly-once guarantee.

## Read Markdown task attachments

Activate a saved task file named `.md` or `.markdown` to open a read-only dialog over the same task. Extensions are case-insensitive, even with generic MIME metadata. Images still open the image preview, including misleading Markdown filenames. Other file cards still download.

Files migrated from removed comments now appear as ordinary task files. They keep the same saved ID, metadata, bytes, and download URL. There are no comment cards, comment composers, or comment drafts. Unsaved files staged in **New task** stay outside preview scope until the task is created and the upload succeeds.

The dialog starts in **Preview**. Select **Raw** to read the exact loaded source, including frontmatter, BOM, CRLF, blank lines, and code whitespace. Both views use one snapshot. View changes do not fetch or write. **Download** always uses the original saved attachment ID and filename, even if preview fails.

Preview accepts valid UTF-8 through 1 MiB of actual bytes. It rejects larger files, invalid UTF-8, NUL, and binary controls other than TAB, LF, and CR. The separate upload and original-download allowance remains 25 MiB. Empty files have a readable message. Missing, denied, and read failures offer **Retry**. Unsupported text and oversized files direct you to **Download**.

Use **Close** or Escape to dismiss. Keyboard focus stays in the dialog. Task shortcuts pause while it is open. Focus returns to the connected attachment card, or **Attach file** if the card is gone. A newer overlay keeps its focus. Opening, switching views, and closing preserve the task route, scroll, title and description edits, editor instance, status, and priority. Normal editor autosaves still run.

Close, replacement, Retry, task changes, unmount, and confirmed removal invalidate older reads. A late response cannot reopen or replace the current preview or take focus. Removal closes a concurrently opened preview only after successful deletion. A failed deletion reports its error and keeps the file usable.

Preview uses the same private document package and scoped stylesheet as Markdown Reader. Leading YAML frontmatter is hidden only in Preview. GFM headings, tables, read-only tasks and bounded known-language highlighting use the common presentation. Unknown languages and fences above 20 KiB stay plain. Raw retains the complete source.

Document-local headings, footnotes and **On this page** stay within the dialog. Ordinary HTTP(S) links use BB preferences. Native modifier intent remains available. Relative filesystem links remain inert because attachments have no filesystem root.

Remote raster images require credential-free CORS. They reject the current BB origin, redirects and unsupported MIME types. Limits are 4 MiB per image, 16 MiB retained per document, four concurrent requests and 32 total requests. Raw, replacement, revocation and close release owned requests and blob URLs. Failed images retain their labels.

Raw HTML and MDX do not execute. No standalone reader installation is needed.

The BBP-54 browser checks in `tests/browser/preview.spec.ts` use the production card and dialog with local fixture transport. The recoverable scenario fails the first preview read, then succeeds after **Retry**. Its Download check clicks the production dialog link and receives a real response from the local Vite fixture server at the production-shaped download path. It checks the exact saved-ID URL, suggested filename, successful completion, and original bytes. The fixture serves only the saved fixture identity and rejects missing, unknown, or duplicate IDs. This is fixture-only transport proof, not installed-server acceptance. The migration API test separately checks real saved-ID routes and blob bytes. Use the [Tasks verification recipe](../.pi/skills/verify-bb-plugins/features/tasks-plus.md) for Playwright screenshots and traces in a fresh output directory.

## Delete a Tasks project

In **Manage → Projects**, the check mark saves a row, the undo arrow cancels its edits,
and the separated trash icon opens deletion confirmation. Save and Cancel affect only
that row's name and colour draft.

The deletion dialog uses the saved project name and prefix, not an unsaved draft.
It counts every task page, including completed and canceled tasks and subtasks.
The displayed total is the count observed during confirmation. Deletion removes
all tasks present when the operation runs, even if the total has since changed.

Type the exact saved prefix, with matching case and no surrounding spaces, then select
**Delete project and tasks**. Deletion is unavailable until the full count loads.
If counting fails, use **Retry task count**. Cancel or Escape closes the dialog before
submission without changing any drafts.

Deletion is permanent. It removes the Tasks project, all its tasks and task-owned
records and attachments. There is no restoration or undo. Linked BB workspace projects,
BB threads and workspace files remain unchanged. Deleting task records does not stop BB workers.

While deletion is pending, row editing, other saves/deletions and dialog dismissal are
blocked. A deletion error keeps the typed confirmation and drafts for manual retry.
A failed inventory refresh after successful deletion is a separate error: the removed
row stays absent, and inventory **Retry** reloads the project choices without deleting again.

## Scan task lists

List rows keep labels out of the table at every width. Labels remain available
in the filter bar, the row's Labels context menu, the selected row's L shortcut,
and task details. Board cards still show their labels.

In a narrow panel, including desktop split view, the status and medium-weight
title lead the row. The key, priority, progress, and other metadata share a
smaller secondary line when they fit. Long titles and dense metadata wrap;
rows are not limited to a fixed height. Wide panels use a compact single line.
Touch targets and readable text sizes remain intact.

## Live thread activity in lists

All tasks, project lists, Active tasks, and expanded subtasks show the current
execution of every attached thread. For example, `2 Working · 1 Idle` counts
both active and idle workers. `1 Failed · 2 Working` keeps a failure visible even
while other workers continue. Summaries show at most two status buckets, with
`+N more` for the remaining threads. Open the summary to inspect every thread's
title, ID, preset, and Starting, Working, Idle, Failed, Removed, or Unavailable status.

Archive state is separate from activity. `1 Failed · 1 Idle · All archived`
means both existing threads are verified archived, including the failed worker.
Mixed states show a verified count such as `1 archived`. Unknown existence or
archive information prevents the all-archived claim and shows Archive unavailable.
Removed attachments do not count as archived; removed-only tasks show `N Removed`.
The drill-down identifies Archived, Not archived, or Archive unavailable for each
remaining thread. Confirmed deletion or BB's explicit not-found response shows
Removed with its retained title and ID, without a link to a deleted thread. Other
lookup errors stay Unavailable, even if their message says "not found".
Archiving never dims the task or hides its title.

Click or keyboard-activate the summary, then follow a thread link to open it in
BB without opening the task. Escape closes the popover or compact drawer and
returns focus to the summary. Row navigation shortcuts pause while it is open.
At constrained widths, metadata wraps below the title.

The overview reads current BB execution and archive/deletion fields rather than cached attachment status.
An unreadable item is Unavailable, never assumed idle or complete. Initial reads
show Threads loading. A task with no attachments has no summary after loading.
Lists refresh on Tasks invalidation, manual refresh, reconnect, and every 60
seconds while mounted. Only displayed parent/subtask rows are enriched, in
batches of at most 500 unique task IDs, with at most eight simultaneous SDK reads.
Repeated thread IDs, environments and metadata reads share settled success, absence
and failure across every sequential chunk of a list refresh. GitHub Insight availability
is checked once per refresh. The next independent refresh reads authoritative sources
again. Chunk sessions end with the load and release on scope change or unmount;
disconnected sessions expire after 60 seconds. The host retains at most eight sessions
and 4096 combined thread, environment and metadata observations per session. All SDK
reads share the eight-read concurrency limit. Capacity or expiry failures remain explicit
and keep available thread and PR identities.

Task workflow, Active-list selection, filters, board cards, CLI and detail responses
are unchanged. Archive, unarchive, deletion and PR updates use the same mounted refresh.
A failed refresh keeps thread and known PR identities but clears current activity,
archive and PR lifecycle claims. Reading status never completes a task, edits
attachments, archives a thread, or changes PR or review state.

## Linked PRs in lists

PR summaries read Draft, Open, Merged and Closed lifecycle from BB's environment lookup.
Optional GitHub Insight version-1 summaries add checks, reviews and merge blockers for attached threads,
including archived threads. Tasks works when GitHub Insight is absent or disabled, or
its detection/metadata reads fail. Basic lifecycle, links and thread/archive information
remain available. The overview makes no per-row GitHub detail, `gh` or GraphQL requests
and adds no global or archived-thread GitHub polling.

One PR has a direct GitHub link such as `PR #42 · Checks failing`. Draft remains the
principal label, for example `PR #42 · Draft, checks failing`. A separate Details control
opens simultaneous check/review conditions, Conflicts, Unresolved comments, Behind,
Other merge blockers and queue activity, plus counts, reported names, observation time,
condition codes, additive decisions and every associated thread. Merged/Closed remain
principal lifecycle labels; obsolete terminal blockers do not become current problems.

Several PRs show a distinct total and at most two primary buckets, for example
`3 PRs · 1 Checks failing · 1 Awaiting review · +1 more`. Each PR contributes to one
primary bucket, ordered by conflicts, failing checks, requested changes, other blockers or
queue failures, running checks, pending review, unresolved comments, behind, queue activity,
then Ready to merge. The highest known problem stays textual beside merged outcomes.
Secondary conditions remain in drill-down. A shared PR counts
once by canonical GitHub URL and retains all attached threads. Equal numbers in
different repositories are separate PRs.

Details stale means open/draft observations are older than one hour. They cannot provide
current check/review claims, even on archived threads. Valid terminal summaries can be
reused at any age unless superseded. Metadata observation time is separate from host
PR updatedAt. Freshness is re-evaluated while mounted, including during slow or failed
refreshes. Retained old counts are labelled Last reported, not current in drill-down.

Details unavailable identifies absent/disabled integration, detection/read failures,
malformed metadata, unsupported versions, producer refresh errors or unresolved conflicts.
Details incomplete keeps usable known conditions while identifying partial reads,
unsupported condition codes or queue information, missing prerequisites and contradictory
reported counts. Aggregate quality counts such as `1 details unavailable` are separate
from primary status counts.

Ready to merge requires an Open, non-draft PR with fresh validated version-1 evidence,
an explicitly empty blocker list, complete check/reviewer counts with no failures,
cancellations, running checks, pending reviews or requested changes, and an explicitly
null queue. Reported names and additive merge/review decisions must not contradict that
evidence. Missing fields are not defaulted into success. Stale, errored, malformed,
unsupported, partially read or conflicting details never establish readiness. Host Open
alone never establishes readiness, and retained results lose readiness as they age even
while a refresh is pending or fails.
Current host associations must also be confirmed for that canonical PR. A failed thread
or environment PR read, or a Removed thread with retained metadata, makes the affected
Open PR's details incomplete. PR identity, known problems and terminal fallback remain.
An unrelated unavailable attachment does not suppress a separately verified Ready PR.

Additive queue metadata does not require queue controls or a separate feature to ship.
Recognized states display Queued, Queued, awaiting checks, Queued, merging or Queue failed.
Any nonempty queue information suppresses readiness, even with empty ordinary blockers.
Unknown fields/states expose incomplete detail and bounded reported queue evidence.
No merge, review, archive or task-completion actions are added.

Same-PR observations reconcile using decisive newer valid evidence. A current host
absence or different-PR association supersedes a former summary. Rich counts apply only
to a compatible canonical identity and lifecycle; unresolved conflicts or unorderable
malformed evidence stay unavailable rather than selecting an attachment by order.

Initial reads show PRs loading. The summary disappears only after completed reads
confirm absence for every attachment. A partial result keeps known PRs and a count
such as `1 lookup unavailable`; a merged PR cannot hide that uncertainty. PRs
unavailable means lookups could not establish any PR identity, not confirmed absence.
Conflicting observations without a newer authoritative lifecycle show Lifecycle
unavailable and keep the link. Failed transport refresh also clears lifecycle claims
while retaining known links until the next successful read.

Activate the summary with pointer, touch or keyboard to open its popover or compact
drawer. Escape returns focus to the control. PR links open GitHub in a new tab;
thread links open BB threads. Neither opens the task. The rest of the row, editing
controls, selection and subtask expansion still work. These summaries apply equally
to All tasks, project lists, Active tasks and visible filtered subtasks. Dense metadata
wraps beneath readable titles and retains thread failure/archive cues using BB theme tokens.

## Save and draft safety

Switching tickets or leaving detail for another Tasks destination waits for the
current ticket's pending description, title, and property saves. Rapid destination
changes use the latest request. A failed save keeps the ticket and latest draft
editable, with a visible **Retry** button. Clean navigation needs no confirmation.
The remembered project or All choice changes only after saving succeeds and the
requested Tasks route is accepted, not when navigation is first requested.

Filters, sort, subtask expansion, and row-property writes also wait for pending
editor saves before changing the list or its saved preferences. If a refresh
removes the selected row while saving fails, the originating row and editor stay
accessible until Retry succeeds.
Removing the last project follows the same rule: the empty-project screen waits
until pending saves succeed and the selected route clears.

Saved task files keep task ownership across selection changes. Switching does not upload files, notify an agent or delegate work. Closing the panel is not an awaited-save guarantee.
Standalone links and thread-side detail keep the same editor and explicit actions.
See [the transition contract](views/detail/README.md) for workspace integration.

## CLI reference

Run `bb tasks --help` or `bb tasks <command> --help` for exact options; help
works at every level, lists each option's accepted values and limits, and exits 0. Unknown commands and options are rejected with the nearest real name, every
missing required value is reported in one error, and a failing invocation that
carries `--json` prints `{ "ok": false, "error": { "code", "message", "hint"? } }`
on stdout while stderr keeps the readable text. Add `--json` to commands when
another command or agent will consume the output.

`--project` takes a tracker project prefix or id such as `PROD`, never a bb
project id (`proj_...`); `bb tasks project list` shows both columns. Repeatable
options (`--label`, `--status`, `--priority`, `--add-label`, `--remove-label`)
also accept one comma-separated list. File paths (`--file`, `--attach`,
`--out`, `--description-file`, `--body-file`) resolve on the invoking machine:
inside an agent thread that is the thread's machine, otherwise the server's
machine; pass `--machine <id-or-name>` to target another enrolled machine.

| Command                                        | Purpose                                                                                                                                                    |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bb tasks status`                              | Show the installed Tasks plugin name and version. Task workflow status lives on `bb tasks list --status` and `bb tasks update --status`.                   |
| `bb tasks project create\|list\|show\|update`  | Manage tracker projects, folders, colors, prefixes, and bb-project links.                                                                                  |
| `bb tasks folder create\|list\|update\|delete` | Organize tracker projects into nested folders. Deleting a folder moves its projects and subfolders to the top level; no tasks are deleted.                 |
| `bb tasks create`                              | Create a task with description, priority, labels, due date, optional parent, and file attachments (repeatable `--attach <path>`).                          |
| `bb tasks list`                                | Page/filter tasks by project, status, priority, label, active agents, search text, or `--ready`/`--blocked`; supports `--sort`, `--limit`, and `--cursor`. |
| `bb tasks show <key-or-id>`                    | Show the complete task record, including blockers, blocked tasks, attachments, subtasks, and attached threads.                                             |
| `bb tasks update <key-or-id>`                  | Update status, priority, title, description, due date, labels, or blockers (`--blocked-by`, `--unblocked-by`).                                             |
| `bb tasks attachment add\|get\|list\|remove`   | Add, fetch, list, or remove attachments. Referenced attachments require `remove --remove-references`.                                                      |
| `bb tasks preset list\|create\|update\|delete` | Manage reusable agent execution presets.                                                                                                                   |
| `bb tasks delegate <key>`                      | Start and attach a new agent thread using a preset.                                                                                                        |
| `bb tasks attach <key-or-id>`                  | Attach the current bb thread to a task when it was not delegated from Tasks.                                                                               |
| `bb tasks detach <key-or-id>`                  | Detach the current bb thread (or `--thread <id>`) from a task, when the user explicitly requests removal of the link.                                      |
| `bb tasks threads <key>`                       | List the bb threads attached to a task: live threads first, newest first.                                                                                  |
| `bb tasks label create\|list\|delete`          | Manage project-scoped labels.                                                                                                                              |
| `bb tasks seed-demo --yes`                     | Create sample folders, projects, labels, tasks for evaluation.                                                                                             |

Statuses are `backlog`, `todo`, `in_progress`, `in_review`, `done`, and
`canceled`. Priorities are `urgent`, `high`, `medium`, `low`, and `none`.

Setting `done` checks the PRs of every attached thread, including archived or completed
threads. An open or draft PR rejects the whole update and directs the caller to
`in_review`. An unavailable lookup does not block completion. Confirmed absence,
merged PRs, and closed PRs also permit completion if the task's other criteria are met.
The same guard applies to board moves. Other edits and statuses do not check PRs.
Tasks do not automatically become done when a PR merges.

### Task dependencies

A task can be blocked by other tasks, in any project. A task is blocked while
one of its blockers is not `done` or `canceled`.

```sh
bb tasks update ABC-5 --blocked-by ABC-3      # ABC-3 must finish first
bb tasks update ABC-5 --unblocked-by ABC-3    # remove the link
bb tasks list --ready                          # tasks with no open blocker
bb tasks list --blocked                        # tasks with an open blocker
```

- `--blocked-by` and `--unblocked-by` take a key or ID and are repeatable.
- A link that makes a cycle fails, and the command saves nothing.
- `--ready` and `--blocked` cannot be used together.
- `update --status in_progress` and `dispatch` on a blocked task still run.
  They print a warning on stderr, or a `warnings` array with `--json`.
- When the last open blocker goes to `done` or `canceled`, the blocked task
  becomes ready without a comment or replacement history entry. No thread is notified.
- The worker prompt of a dispatched task has a "Blocked by" section.

### Creator-thread attribution

Each task records a nullable `createdByThreadId`. The CLI copies the invoking
thread context supplied by BB from `BB_THREAD_ID`. Human UI creation and detail
subtask creation leave it null. JSON task reads include the field. Task details
show it under **Created in thread**. The row opens the saved thread in BB and
shows its full ID. Titles use the first nonblank thread title, title fallback,
or saved ID. Loading and unavailable lookups keep that ID without claiming an
archive state. Attribution has no unlink or detach control and stays separate
from attached execution threads.

Creator state never blocks a task. Creation, edits, board moves, and reorders to
`todo` do not look up the creator or require archival. `--blocked`, `--ready`,
`openBlockerCount`, and `blocked` use only explicit task dependencies. List,
board, and subtask badges count tasks only. Resolved dependencies stay linked
in a separate group and do not enter open blocker counts.

Creator metadata uses the existing detail refresh behavior. Immediate archive
label updates are not guaranteed. A failed detail save keeps the unsaved draft
and offers Retry, as other save failures do.

Migration 13 backfills the field once from standalone `Source bbthread://thr_…`
or `Source discussion: bbthread://thr_…` lines. Multiple distinct IDs, malformed
references, and missing sources are skipped. Duplicate references to the same ID
are unambiguous. Descriptions and timestamps stay unchanged. Plugin logs report
the updated count and each skipped task ID and reason. The offline import
migration also prints the report as JSON. Do not activate this migration against
existing data without a consistent backup and separate operator approval.

MCP task tools and remote-access policy are unchanged. MCP support is deferred
to BBP-319 by Koen's approval.
Task lists default to 100 rows and accept `--limit 1-500`. JSON output is
`{ tasks, nextCursor, limit }`; human output prints the continuation option
when another page exists. The cursor is opaque and tied to the filters, sort,
and current task-list revision. If tasks are added, removed, reordered, or
updated between requests—or label links/names, active task threads, or project
prefixes change—the old cursor is rejected. Restart from the first page rather
than traversing an inconsistent snapshot.

## Agents, delegation, and presets

Linking a Tasks project to a bb project enables delegation. Open a task, choose
**Delegate**, select a preset, and optionally add instructions. A preset
defines the provider, model, reasoning level, optional service tier, permission
mode, and reusable instructions. Presets are user-defined, so create the worker profiles your team
uses repeatedly before dispatching work.

Delegation creates a worker thread in the linked bb project, attaches that
thread to the task, and advances a `backlog` or `todo` task to `in_progress`.
The worker receives the full task description, blockers, subtasks, task
attachment references, preset instructions and explicit extra instructions.
Useful review-readiness, completion, failure, blocker and decision reports go in the linked work thread. Report relevant checks and limits, and distinguish reported from verified evidence. Workers read current requirements and blockers before work. Use `in_review` while required review remains and `done` only after all completion gates.

If work begins outside the Delegate action, the agent can associate its current
thread with `bb tasks attach KEY`. Keep task-to-thread links when work completes,
enters review, is handed off, is replaced, fails, or moves to other work. Linked
Done tasks remain visible and openable in the thread header.

Manual removal remains available with `bb tasks detach KEY [--thread <id>]`
and each thread card's detach control. Agents detach only when the user
explicitly requests removal of that task-to-thread link. Detaching does not
stop the thread or change the task status. The task page and `bb tasks threads`
list live threads before completed or failed ones, newest first.

This is agent guidance, not a server-enforced detach permission check. New
worker prompts and newly read Tasks skills use the retention rule. Previously
delivered prompts and existing detached links remain unchanged; this update
does not restore links or rewrite task histories. Retained links grant no new
ownership or reporting authority and do not dispatch work.

## Task mentions

Type `@` in the bb composer and select **Tasks** to search by task key or title.
Sending the mention gives the agent the task key, title, full description and a
pointer to read current details when needed. It does not assign work or direct
attachment, delegation or status changes. Tasks linked to the current
bb project still rank first.

Inside a task description, `@` also inserts a task pill. These
references are stored in Markdown as `[PROD-1](bbtask://PROD-1)`, so they remain
portable in task content.

The Tasks skill separates read-only questions from assigned task work. A task
reference alone does not authorize changes. Detailed operation references load
only when the requested operation needs them.

## Project navigation

Choose a project or **All projects** from the picker above the ticket list or
board. The picker shows the current scope and groups projects by folder. Nested
folders use a full path such as `Work / Products`. Changing scope restores that
scope's saved filters and sort, updates its label choices and New task default,
and remembers the accepted project or All choice.

The **Tasks navigation** menu beside New task opens **Active**, **Manage**, and
**New project**. Active always spans all projects and does not replace the
remembered scope. Under **Manage**, use **Presets** to create or edit agent presets
and **Folders** to organize projects. With no projects, the header and empty
state offer New project instead of an empty picker.

The permanent right-hand Navigation pane is no longer registered. The sidebar
count and command-palette entry points remain available. On narrow panels, long
project names truncate, New task becomes icon-only, and List/Board stays available
in Tasks navigation when the inline toggle does not fit.

## Browse and edit side by side

All, Active, and project lists fill the main Tasks area. Selecting a row opens its
existing editable ticket in BB's native right-hand **Ticket** tab, alongside the
host's Browser and Terminal tabs. BB owns pane resizing and its compact drawer;
Tasks does not create an inner split. The selected row stays highlighted, both
areas scroll independently, and selection does not focus an editor.

The detail keeps title, description, properties, dependencies, subtasks, files,
linked threads, and delegation. Pending autosaves must succeed before
selection changes. Retry a failed save without leaving the originating draft.

Browse links carry optional selection, for example `all?task=TSK-2` or
`PROJECT_ID?view=list&task=TSK-2`. Selection replaces the current history entry.
A reopened browse link selects only a task present in the settled visible list.
Selection follows the rendered filtered/sorted groups, including expanded children
and dimmed parents. Loading and failed refreshes keep it. A settled filter, collapse,
edit, or deletion that removes the row safely clears selection and returns to the
selection prompt. Changing projects clears the old selection after pending saves.
Embedded subtask and dependency links select visible rows in place. Other task
links open standalone detail without changing remembered scope. Board routes,
standalone task links, mentions, CLI commands, and thread-side embeds keep their
existing destinations.

Switching to Browser or Terminal, or closing Ticket, keeps the selected editor
and its drafts alive while the Tasks page remains mounted. Reopening Ticket
returns to that editor; selecting another row deliberately reveals Ticket.
Refresh and resize do not reopen a tab you closed or move focus from another pane.
A delayed save does not undo a host-tab switch made while it was pending.

If navigation needs to save a parked editor, Tasks reveals its originating Ticket
pane so a failed save remains retryable. Inactive editor menus close and its
controls cannot claim keys. If BB declines to open the pane, the same retained
editor temporarily occupies Tasks so you can correct the draft or retry its save.
Try Ticket pane again restores native placement; Back to list remains save-guarded.

Escape from non-editable detail saves pending edits and returns focus to the
selected row without scrolling or clearing selection. BB's own controls manage
its narrow-layout drawer and tab closure; there is no plugin Back-to-list layout.

In All tasks, Active work, and project lists, activate a status header to hide or
show its rows. The full-width button supports click, touch, Enter, and Space. Its
chevron shows the section state. The header and count remain visible. Section
counts and filter counts do not change.

Sections start expanded. Each list saves its own choices on this device. All tasks,
Active work, and each project restore separate choices when you return, including
after the list unmounts. Filters, sorting, and Clear retain these choices. A section
with no matching rows returns in its saved state with its current count. A filter
that matches only a child does not open its collapsed section. Reopen the section
to see the dimmed parent and matching child. Section toggles do not change saved
subtask expansion.

Saved section choices also restore after a panel reload or app restart when browser
storage remains available. They are local to this browser profile and device, not
synced. Existing preferences without section choices keep valid filters and sorting
and start expanded. Invalid section fields use expanded defaults; unknown statuses
are ignored and duplicate choices apply once. Unsupported future preference
versions remain unchanged on disk, even if their scope format is unreadable.

Storage read or write failures do not stop section toggles in the mounted list.
These temporary choices are not guaranteed to survive navigation or reload. If
browser storage is cleared, saved section choices, filters and sorting are lost;
sections start expanded again. No server copy restores these preferences.

Hidden rows are not part of task keyboard navigation. In every list scope, Tasks
saves pending edits before a collapse hides the selected task. A failed save keeps
the section open and the draft available for Retry save. Navigation return restores
scroll against the saved section layout, even when only headers remain. Scroll
stays within the available range; hidden panes do not replace its saved position.

Long row titles and important metadata wrap in constrained list containers.
Status, priority, and expansion controls have larger coarse-pointer targets.
Board and thread-side detail layouts are unchanged.

Title and description drafts stay with the mounted Tasks session when Ticket is parked. Saved task files keep their owner. Tab switches and resize do not upload, notify or delegate. Closing the Tasks page or reloading the browser ends session retention.

## Remembered project scope

Opening Tasks without a destination restores the last Tasks project or your
explicit All projects choice. This memory belongs to the browser profile and
applies across BB projects. It does not follow the current BB project's link,
change CLI project inference, or sync to another browser or device.

- Explicit project links and **Go to All tasks** override and update that choice.
- **Active**, **Manage**, and direct `task/<key>` links take precedence without
  changing the remembered scope. A cross-project task link opens its named task
  without selecting that project first.
- First use defaults to All projects. Restoration waits for a successful project
  inventory before deciding a remembered project was deleted and falling back
  to All. Failed inventory requests offer **Retry** without erasing the choice.
- Unavailable or malformed browser storage does not block selection. Choices
  still work for the current session; future-version preference documents remain
  untouched. Storage failures can prevent persistence across a page reload.

Project list/board preferences remain separate. List filters and sort persist in
browser storage per All, Active, and project scope; they are not encoded in the
URL. Scope restoration leaves those preferences, expanded subtasks, and list
scroll preferences unchanged.

## Keyboard shortcuts

Press `?` in the Tasks panel to see every shortcut, generated from the same
shortcut definitions as the listener. Single keys do nothing while typing in
inputs or rich text, during composition, with Cmd/Ctrl/Alt held, inside another
BB pane, or while a menu or dialog is open. Escape never discards an editor draft.

| Where            | Keys                                                                                                                               |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Anywhere         | `c` new task, `?` shortcuts, `v` list or board on project routes                                                                   |
| Browse workspace | `j` `k` / `↓` `↑` select next/previous preview from either non-editable pane; `[` `]` and pager buttons use the same visible order |
| List row         | `Enter` `o` select the row and focus its loaded preview; `s` status, `p` priority, `l` labels on the focused selected row          |
| Ticket detail    | `Esc` return to the same row; `s` `p` `l` properties, `d` dispatch preset menu                                                     |
| Board            | `h` `l` / `←` `→` column, `j` `k` / `↓` `↑` card, `Enter` `o` open, `s` status, `p` priority                                       |
| Standalone task  | `Esc` back, `[` `]` previous/next in the existing standalone pager order; detail property, dispatch-menu keys as above             |

Movement starts at the first row in either direction with no selection, clamps at
the ends, and waits for settled filtered/sorted order, including expanded subtasks
and dimmed parents. Tab focus alone does not change selection. Movement focuses
and scrolls the selected row. Enter waits for the selected lookup and a visible
Ticket pane before focusing its non-editable container, including on a retryable
error. Escape restores row focus without scrolling or clearing selection.

Selection and context changes wait for safe saves. Failure leaves the origin,
draft, selection, and Retry accessible. A superseded request cannot steal focus.
Property keys belong only to the focused pane, even while both panes stay mounted.
Closing help or a row menu restores its prior focus. Navigation never uploads a file, notifies, or delegates.

The bb command palette (`Mod+Shift+P`) also lists **Tasks: New task**,
**Tasks: Go to All tasks**, **Tasks: Go to Active tasks**, **Tasks: Go to
Manage**, **Tasks: Show keyboard shortcuts**, and **Tasks: Switch project**.
They have no default keys;
bind your own in bb.

### Change the open task's properties

Open a loaded task through its task route in the Tasks panel. Press Cmd+Shift+P,
then choose **Tasks: Change status**, **Tasks: Set priority**, **Tasks: Set due date**, **Tasks: Edit labels**, or **Tasks: Change linked BB project**.
You can assign personal bindings in **Settings > Keyboard**. The plugin supplies no default bindings.

Each command opens the existing picker for the visible layout and places keyboard focus inside it.
Choose a value to save. Escape closes the picker without choosing a value and returns focus to its visible trigger.
Entering In progress still requires the existing confirmation if the task is blocked.
Commands do not target focused list rows, board cards, embedded views or hidden retained panels.
Loading, missing and failed task lookups are unavailable.

**Tasks: Set due date** offers Today, Tomorrow, Next week, and a native custom date input.
Choose a preset or select a non-empty custom date to save it. If a date is set, choose **Remove due date** to clear it.
Opening the picker or pressing Escape without a choice does not change the task. There is no bare-key due-date shortcut.

**Tasks: Change linked BB project** opens the visible linked-project picker once the task's tracker project has loaded.
The picker names that tracker project and explains that the link applies to all its tasks.
Select a BB project, then choose **Save**, or choose **Unlink** to remove the current link.
Opening, changing the unsaved selection, or pressing Escape does not save. Failed saves retain the selection and report the error.
This changes the shared tracker-project link only. It does not move tasks or existing threads, or start an agent.
There is no bare-key linked-project shortcut.

**Tasks: Dispatch task...** opens the visible preset menu, as does `d`. Opening it or pressing Escape starts no agent.
Only selecting a preset starts an agent for the open task. Blocked-work confirmation and delegation errors still apply.
The command is unavailable while presets load, fail to load, are missing, or the shown control awaits confirmation or delegation.
The mouse primary button still dispatches with the last preset.

### Navigate the open task

On a loaded standalone task, press Cmd+Shift+P and choose **Tasks: Previous task**, **Tasks: Next task**, or **Tasks: Back**.
Personal bindings are available in **Settings > Keyboard**, with no plugin defaults.
Previous and Next share the existing `[` and `]` pager actions, even when a narrow layout hides the pager buttons.

The standalone pager includes top-level tasks in its project scope, or across projects.
It groups tasks by status and keeps their existing order within each status.
It does not use browse filters, browse sort, expanded subtasks, or Active-only filtering.
A direction is unavailable at an end or before its destination is known. Invoking it does nothing and queues no navigation.

Back returns to the remembered browse route, including the original project list or board after paging.
A direct task link without a remembered route falls back to All tasks, just like the Back button and Escape.
Navigation does not update tasks or projects, or start an agent. These commands target only the loaded, shown standalone task.

Nine detail commands are registered. Write a comment is not registered because task comments were removed.

### Switch Tasks projects

1. Open BB's command palette.
2. Select **Tasks: Switch project**.
3. Search by project name or prefix, then select a project.

In the picker, use Ctrl+N or ArrowDown for the next result and Ctrl+P or
ArrowUp for the previous result. Navigation stops at each end. Press Enter to
select, or click a result. The current project is marked. Escape or Close cancels
and returns focus to Tasks, not to BB's command palette.

This switches a Tasks tracker project, not BB's workspace project. Pending task
edits must save before the project changes. A failed save keeps the task and draft
available for retry. The destination uses its saved list or board preference.
There is no direct board shortcut for the picker, including Shift+P.

## Known limitations

- The **Auto** delegation preset is deferred; choose an explicit preset.
- Browser preferences are local to the browser profile, not synced across devices.

## Fast follow

- Add a command palette entry for Tasks to cmd-K.
