#!/usr/bin/env bash
set -euo pipefail

# BB runs this hook from the new worktree's repository root.
if ! command -v bun >/dev/null 2>&1; then
  echo "Setup requires Bun 1.5.0 or newer on PATH. Install Bun and retry." >&2
  exit 1
fi

if ! version="$(bun --version)"; then
  echo "Bun could not run. Repair Bun and retry setup." >&2
  exit 1
fi
if [[ ! "$version" =~ ^([0-9]+)\.([0-9]+)\. ]] || (( 10#${BASH_REMATCH[1]} < 1 || (10#${BASH_REMATCH[1]} == 1 && 10#${BASH_REMATCH[2]} < 5) )); then
  echo "Setup requires Bun 1.5.0 or newer; found $version. Upgrade Bun and retry." >&2
  exit 1
fi

# Include development tools even when the host sets NODE_ENV=production.
unset NODE_ENV
if [ ! -f bun.lock ]; then
  echo "Setup requires bun.lock. Restore the committed root lockfile and retry." >&2
  exit 1
fi

echo "Installing locked workspace development dependencies"
bun install --frozen-lockfile
echo "Building shared Markdown for plugin consumers"
(cd packages/markdown-document && bun run build)
echo "Wiring repository Git hooks"
"${BASH:-bash}" scripts/setup-git-hooks.sh

echo "Local dependency setup complete. BB plugins were not installed or reloaded."
echo "Browser tests and Tasks Plus checks also need browser binaries and the SQLite CLI."
