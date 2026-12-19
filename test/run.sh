#!/usr/bin/env bash
# Runs every test offline. One "PASS <name>" line per case; rc 0 only if all pass.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT
node --test --test-reporter=tap "$here/proof-gate.test.cjs" >"$tmp" 2>&1
rc=$?
awk '
  /^ *ok [0-9]+ - /     { sub(/^ *ok [0-9]+ - /, ""); print "PASS " $0; pass++; next }
  /^ *not ok [0-9]+ - / { sub(/^ *not ok [0-9]+ - /, ""); print "FAIL " $0; fail++; next }
  /^# hook invocations/ { print }
  END { printf "TOTAL pass=%d fail=%d\n", pass, fail }
' "$tmp"
if [ "$rc" -ne 0 ]; then grep -E '^\s+(error|expected|actual|message|hook-output):' "$tmp" | head -30; fi
exit "$rc"
