#!/usr/bin/env bash
# Usage: bash test/run.sh [test-file [tap-out]]
# Runs every test offline. One "PASS <name>" line per case; rc 0 only if all pass.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
file="${1:-$here/proof-gate.test.cjs}"
if [ -n "${2:-}" ]; then tmp="$2"; else tmp="$(mktemp)"; trap 'rm -f "$tmp"' EXIT; fi
node --test --test-reporter=tap "$file" >"$tmp" 2>&1
rc=$?
awk '
  /^ *ok [0-9]+ - /     { sub(/^ *ok [0-9]+ - /, ""); print "PASS " $0; pass++; next }
  /^ *not ok [0-9]+ - / { sub(/^ *not ok [0-9]+ - /, ""); print "FAIL " $0; fail++; next }
  /^# hook invocations/ { print }
  END { printf "TOTAL pass=%d fail=%d\n", pass, fail }
' "$tmp"
if [ "$rc" -ne 0 ]; then grep -E '^(#\s+|\s+)(error|expected|actual|message|hook-output):' "$tmp" | head -30; fi
exit "$rc"
