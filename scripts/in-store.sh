#!/usr/bin/env bash
# Succeeds when the Marketplace already has this version. Used by publish.yml: scripts/in-store.sh 1.2.3
cd "$(dirname "$0")/../packages/extension" || exit 1
versions=$(pnpm exec vsce show chiragvijay.agent-coordinator --json | jq -r '.versions[].version')
echo "In the store: ${versions//$'\n'/ }"
grep -qxF "$1" <<< "$versions"
