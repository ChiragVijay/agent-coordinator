#!/usr/bin/env bash
# Prints the versions that the Marketplace has, one on a line. Used by publish.yml.
cd "$(dirname "$0")/../packages/extension" || exit 1
if ! found=$(pnpm exec vsce show chiragvijay.agent-coordinator --json); then
  echo "::error::Could not ask the Marketplace which versions it has. Use Re-run failed jobs." >&2
  exit 1
fi
[ "$found" = undefined ] || jq -r '.versions[].version' <<< "$found"
