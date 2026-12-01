#!/usr/bin/env bash
# Reset the demo workspace between participants / takes.
set -euo pipefail
cd "$(dirname "$0")/.."
rm -f demo/EXAMPLE-PROJECT/.claude/settings.local.json demo/EXAMPLE-PROJECT/.vscode/agent-access.json demo/EXAMPLE-PROJECT/.vscode/agent-access-log.jsonl demo/EXAMPLE-PROJECT/SUMMARY.md demo/EXAMPLE-PROJECT/config.py
git checkout -q -- demo/EXAMPLE-PROJECT 2>/dev/null || true
git clean -fdq demo/EXAMPLE-PROJECT 2>/dev/null || true
printf 'scratch\n' > demo/EXAMPLE-PROJECT/old_output.tmp
echo "demo reset"
