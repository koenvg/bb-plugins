# Koen Theme

A selectable BB theme with a neutral light and dark palette, Georgia for chat messages and Markdown Reader document text, quiet inline code, native system sans for app controls and the composer, and Inter for the sidebar. Messages use 17px text and the composer uses 16px text. Thread titles use 14px regular text, unread emphasis uses weight 500, and group headings use 14px at weight 500. Code and Raw view stay monospaced.

Version `0.2.0` requires BB `>=0.46` and Plugin SDK `>=0.6.37 <0.7`. There is no frontend bundle, runtime dependency, account, embedded font, font download, or thread-list replacement. Inter comes from BB, and reading text uses system Georgia with a serif fallback. Compose Chat is not required.

## Install from Git

Use a published revision containing this package. The commands below work after the package reaches `main`:

```sh
bb plugin install git:https://github.com/koenvg/bb-plugins.git@main --subdirectory bb-plugin-codex-inspired
bb theme show plugin:codex-inspired:codex-inspired --css
```

Installation adds a choice to Settings > Appearance. It does not change your active theme. Select Koen Theme there or run:

```sh
bb theme set plugin:codex-inspired:codex-inspired
```

BB stores the palette server-side and applies it to all clients. Each client keeps its light or dark preference. Fonts plugin overrides keep their normal precedence. This theme does not change Fonts settings, navigation, project grouping, or thread-list behavior.

## Develop and install locally

Use Node `>=26.15.1 <27`, matching the repository's test workflow. Run these commands in a durable checkout. BB references a local-path plugin in place, so do not use a temporary worktree for a permanent installation.

```sh
cd bb-plugin-codex-inspired
bun install --frozen-lockfile
bun run test
bun run typecheck
bb plugin types --check
bun run build
bb plugin install .
```

Tests need neither BB nor account credentials. Building, SDK pin checking, and installation require a compatible BB CLI. Tests check the BB theme size limit, absence of embedded or remote fonts, reading-font and inline-code scope, the approved CSS checksum, manifest paths and identity, package file declarations, and side-effect-free backend activation.

For later source changes, rerun checks and build, then use `bb plugin reload codex-inspired`. To move an existing local installation, build and verify the new package first, then run:

```sh
bb plugin install path:/absolute/path/bb-plugins/bb-plugin-codex-inspired
bb plugin source codex-inspired --json
bb theme show --json
```

Use the same plugin identity; do not uninstall first. Confirm the source path, enabled state, selected theme, and resolved CSS before deleting an old copy. Keep the old directory if any required check fails or is blocked. Stop if its contents or the BB registration changed during the move.

## Selector contract

`themes/codex-inspired.css` contains the approved stylesheet, SHA256 `8734cbf072ba6444de26b368690ec27cd7f17ad562f9500d228f9cbf009eb266`. Intentional future appearance changes require approval, an updated checksum, and a new version.

The selectors depend on current BB and Threads with PRs markup, not a stable SDK styling API:

- `[data-sidebar="sidebar"]` scopes Inter to the desktop sidebar and responsive drawer.
- `[data-sidebar-thread-id]` sets thread-name anchors to 14px. `.font-semibold` on the same anchor sets unread emphasis to weight 500.
- `[class~="group/header"] .truncate.font-semibold` identifies group headings.
- `:is([data-page-scroll-viewport] > * > :has([data-timeline-row-list]), [data-page-scroll-viewport] [data-scroll-footer] .chat-prompt-box)` widens the chat stream and composer together from 760px to 960px across both attached and scrolled-up states.
- `[data-message-column]`, `[data-markdown-preview]`, and the Subagents viewer's `.pi-subagents .pi-subagents-prose` hook set 17px (`1.0625rem`) reading text at `1.65` line height with `optimizeLegibility` kerning without enlarging navigation or tool logs. Chat prose (`[data-message-column] [data-markdown-preview]`) also sets `10px` paragraph, `12px` list, and `5px` list-item bottom margins.
- `form[data-promptbox] [contenteditable="true"]` targets the composer editor. The form retains the approved radius and shadow.
- Chat Markdown, `.markdown-reader .mr-prose`, and `.pi-subagents .pi-subagents-prose` use Georgia for reading text. Controls inside these surfaces retain system sans; code retains monospace. Viewer labels, metadata, and escaped tool payloads remain outside the prose hook. The Markdown Reader toolbar, outline, and Raw view are not restyled.
- Inline code spans (`:not(pre) > code:not(pre code)`) inside those reading surfaces use `0.83em` weight-500 monospace type, inherited line height, `1.5px 5px` padding, a `4px` radius, a soft muted background (`92%` `--muted`), and a hairline border (`--border-hairline`), leaving fenced `pre code` blocks and link colors untouched.
- The narrow coarse-pointer rule retains BB's larger touch typography without changing sidebar width or drawer layout.
- `:is(button, [role="button"]):focus-visible` adds a 3px host-ring outline with a 3px gap. It overrides the host's thin focus utility without changing fills, hover styles, or input focus. Native disabled and `aria-disabled="true"` buttons are excluded.

Check actual regular and unread thread titles, group headings, code metadata, messages, inline code, and the composer in light, dark, and narrow layouts after BB or thread-list upgrades. A fixture alone cannot verify BB's cascade. The CSS has no `!important` declarations, embedded font files, or external font requests.

## Build and packaging

`bun run build` emits `dist/server.js`, its source map, and SDK/identity metadata. CSS remains a manifest-referenced file. Build before `npm pack`; use `npm pack --dry-run` to inspect the release contents. Generated `dist/` and tarballs are not source files and must not be committed.

The package keeps `server.ts` for Git source installs. The type-only SDK import needs no production dependency. Built backend artifacts also ship in packed releases. Each plugin is versioned independently; no release tag or marketplace publication is needed for direct Git installation.

## Rollback

Switch to BB's default theme before disabling or removing this plugin:

```sh
bb theme set default
```

Disabling the plugin removes its theme choice. Ayu remains a separate theme only when its owning plugin is loaded. The CSS comment refers to `plugin:ayu:ayu-light`; that is not a bundled rollback dependency.

Compose Chat can use BB's existing color and font tokens without importing this CSS or selecting a theme on activation. Keep chat layout changes separate from this optional palette.
