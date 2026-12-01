#!/usr/bin/env bash
# Launch the Extension Development Host on the demo project with a clean environment.
# Strips every CLAUDE*/CLAUDECODE variable so a `claude` started in the Dev Host terminal
# is a normal, transcript-saving session even if this script is run from inside Claude Code.
set -euo pipefail
cd "$(dirname "$0")/.."
CODE="/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"
if curl -s -m 1 http://127.0.0.1:48731/health >/dev/null; then
  echo "A Dev Host is already running on port 48731. Close that window (Shift-Cmd-W) first." >&2
  exit 1
fi
scripts/reset-demo.sh
npm run compile --silent
UNSET=()
for v in $(env | cut -d= -f1 | grep -E '^(CLAUDE|CLAUDECODE)'); do UNSET+=(-u "$v"); done
env "${UNSET[@]}" "$CODE" --new-window --extensionDevelopmentPath="$PWD" "$PWD/demo/EXAMPLE-PROJECT" >/dev/null 2>&1 &
for _ in $(seq 1 45); do
  if curl -s -m 1 http://127.0.0.1:48731/health; then echo; echo "Dev Host ready (clean environment)."; exit 0; fi
  sleep 1
done
echo "Dev Host did not come up within 45 s; check View → Output → Protect." >&2
exit 1
