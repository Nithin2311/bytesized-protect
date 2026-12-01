#!/usr/bin/env bash
# Build dist/ByteSized-Study-Bundle.zip: Protect .vsix + study kit + study.py + runbook + results template.
# Usage: study/build-bundle.sh      (the study kit is vendored in study/kit)
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f study/kit/tools/kit.py ] || { echo "study/kit is missing" >&2; exit 1; }

npm test --silent
npm run package --silent
VSIX="$(ls -t dist/protect-*.vsix | head -1)"
command -v tectonic >/dev/null || { echo "tectonic not found (brew install tectonic); needed for the session packet" >&2; exit 1; }
mkdir -p dist/forms
tectonic --outdir dist/forms study/forms/session-packet.tex >/dev/null 2>&1

OUT=dist/ByteSized-Study-Bundle
rm -rf "$OUT" "$OUT.zip"
mkdir -p "$OUT"
cp -R study/kit "$OUT/kit"
rm -rf "$OUT/kit/runs" "$OUT/kit/tools/__pycache__"
cp study/study.py study/RUNBOOK.md study/results-template.csv "$VSIX" "$OUT/"
mkdir -p "$OUT/forms"
cp dist/forms/session-packet.pdf "$OUT/forms/ByteSized-Session-Packet.pdf"
(cd dist && zip -qr -X ByteSized-Study-Bundle.zip ByteSized-Study-Bundle -x '*.DS_Store' '*/__pycache__/*')
echo "Built $(pwd)/dist/ByteSized-Study-Bundle.zip"
unzip -l dist/ByteSized-Study-Bundle.zip | tail -1
