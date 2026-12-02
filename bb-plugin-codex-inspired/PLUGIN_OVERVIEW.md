Read chat and Markdown documents in Georgia, with subtle inline code, an Inter sidebar, and a neutral palette. One stylesheet supports both light and dark mode.

## Typography

Chat messages and subagent prose use Georgia at 17px with `1.65` line height inside a 960px chat column. Markdown Reader document text also uses Georgia. Inline code spans inside reading text use `0.83em` weight-500 monospace type with tight padding, a muted background, and a hairline border, leaving fenced code blocks and link colors untouched. The composer keeps native system sans at 16px; the reader's toolbar, outline, and Raw view keep their original fonts. Sidebar thread names use 14px regular text, unread names use medium emphasis, and group headings use 14px medium text. File paths, branch metadata, and code keep a monospace font. Narrow touch screens retain BB's larger small-text tokens.

## Selection and compatibility

Installing the plugin adds Koen Theme to Settings > Appearance. It changes nothing until you select the theme. The palette applies across BB clients, while each client keeps its light or dark preference. Switching to another palette removes this theme's styling.

The plugin does not replace navigation or the thread list, alter Fonts plugin settings, embed web fonts, or download fonts. Inter is already bundled in BB, and reading text uses system Georgia with a serif fallback. Ayu and other palettes remain separate choices when their owning plugins are loaded.

## Requirements

BB `>=0.46` and Plugin SDK `>=0.6.37 <0.7`. The sidebar typography rules depend on current BB and Threads with PRs markup. Theme and thread-list upgrades should be checked together. No external service or account is required.
