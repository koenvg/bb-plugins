#!/usr/bin/env bash
set -euo pipefail

if ! command -v git >/dev/null 2>&1; then
  exit 0
fi

if ! repo_root="$(git rev-parse --show-toplevel 2>/dev/null)"; then
  exit 0
fi

if [ ! -d "$repo_root/.githooks" ]; then
  echo "Git hook setup failed: missing $repo_root/.githooks directory." >&2
  exit 1
fi

config_status=0
current_hooks_path="$(git config --local --get core.hooksPath)" || config_status=$?

if [ "$config_status" -gt 1 ]; then
  echo "Git hook setup failed: unable to read local core.hooksPath (exit $config_status)." >&2
  exit "$config_status"
fi

if [ "$config_status" -eq 0 ] && [ "$current_hooks_path" = ".githooks" ]; then
  exit 0
fi

git config --local core.hooksPath .githooks
