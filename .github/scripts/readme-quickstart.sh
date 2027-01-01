#!/usr/bin/env bash
set -euo pipefail

readme="${1:-README.md}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

awk -v dir="$work" '
  /^## / { in_quickstart = ($0 == "## Quickstart") }
  in_quickstart && /^```bash$/ { n++; capture = 1; next }
  capture && /^```$/ { capture = 0; next }
  capture { print > (dir "/block-" n ".sh") }
' "$readme"

ran=0
for block in "$work"/block-*.sh; do
  [ -e "$block" ] || break
  if grep -q '^git clone' "$block"; then continue; fi
  bash -euo pipefail "$block"
  ran=$((ran + 1))
done
[ "$ran" -ge 2 ] || { echo "README quickstart: expected at least 2 runnable blocks, ran $ran" >&2; exit 1; }

compgen -G "../my-agent/.agentrec/runs/*.json" >/dev/null || { echo "README quickstart: no trace produced" >&2; exit 1; }
