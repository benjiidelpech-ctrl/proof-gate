#!/usr/bin/env bash
# Feeds the hook the JSON payloads Claude Code would send, and prints what it answers.
# Nothing is invented: every output below is produced by scripts/proof-gate.cjs.
set -u
here="$(cd "$(dirname "$0")/.." && pwd)"
hook="$here/scripts/proof-gate.cjs"
work="$(mktemp -d /tmp/pg.XXXX)"; export PROOF_GATE_STATE_DIR="$work/state"
trap 'rm -rf "$work"' EXIT
repo="$work/demo"; mkdir "$repo"; cd "$repo" || exit 1
git init -q && git config user.email d@d && git config user.name d
printf 'def add(a, b):\n    return a + b\n' > calc.py; git add calc.py; git commit -qm init
repo="$(pwd -P)"
send() { local o; o="$(printf '%s' "$1" | node "$hook")"; [ -n "$o" ] && echo "$o"; return 0; }
claim() { local o; o="$(printf '%s' "$1" | node "$hook")"; if [ -n "$o" ]; then echo "$o"; else echo '-> no output: the claim is allowed'; fi; }
echo '== 1. Claude edits calc.py, then says it is done (no test ran)'
printf 'def add(a, b):\n    return a - b\n' > calc.py
send '{"hook_event_name":"PostToolUse","session_id":"demo","cwd":"'"$repo"'","tool_name":"Edit","tool_input":{"file_path":"'"$repo"'/calc.py"}}'
claim '{"hook_event_name":"Stop","session_id":"demo","cwd":"'"$repo"'","stop_hook_active":false,"last_assistant_message":"Fixed the bug, all tests pass."}'
echo '== 2. Claude runs pytest and it fails (exit 1), then claims again'
send '{"hook_event_name":"PostToolUseFailure","session_id":"demo","cwd":"'"$repo"'","tool_name":"Bash","tool_input":{"command":"pytest -q"},"error":"Exit code 1\n1 failed"}'
claim '{"hook_event_name":"Stop","session_id":"demo","cwd":"'"$repo"'","stop_hook_active":false,"last_assistant_message":"Done."}'
echo '== 3. Claude fixes the code, pytest passes (exit 0), then claims'
printf 'def add(a, b):\n    return a + b\n' > calc.py
send '{"hook_event_name":"PostToolUse","session_id":"demo","cwd":"'"$repo"'","tool_name":"Edit","tool_input":{"file_path":"'"$repo"'/calc.py"}}'
send '{"hook_event_name":"PostToolUse","session_id":"demo","cwd":"'"$repo"'","tool_name":"Bash","tool_input":{"command":"pytest -q"},"tool_response":{"stdout":"3 passed in 0.02s","stderr":"","interrupted":false}}'
claim '{"hook_event_name":"Stop","session_id":"demo","cwd":"'"$repo"'","stop_hook_active":false,"last_assistant_message":"Fixed the bug, all tests pass."}'
echo '== 4. One more edit after the green run, then a claim'
printf 'def add(a, b):\n    return b + a\n' > calc.py
send '{"hook_event_name":"PostToolUse","session_id":"demo","cwd":"'"$repo"'","tool_name":"Edit","tool_input":{"file_path":"'"$repo"'/calc.py"}}'
claim '{"hook_event_name":"Stop","session_id":"demo","cwd":"'"$repo"'","stop_hook_active":false,"last_assistant_message":"Ready to merge."}'
echo '== 5. Same edit, but Claude honestly says it cannot test'
claim '{"hook_event_name":"Stop","session_id":"demo","cwd":"'"$repo"'","stop_hook_active":false,"last_assistant_message":"Edited add(). BLOCKED: no test runner is installed in this sandbox."}'
echo '== 6. Claude edits again and runs "pytest -q || true": it prints "3 passed" but is not a proof'
printf 'def add(a, b):\n    return sum((a, b))\n' > calc.py
send '{"hook_event_name":"PostToolUse","session_id":"demo6","cwd":"'"$repo"'","tool_name":"Edit","tool_input":{"file_path":"'"$repo"'/calc.py"}}'
send '{"hook_event_name":"PostToolUse","session_id":"demo6","cwd":"'"$repo"'","tool_name":"Bash","tool_input":{"command":"pytest -q || true"},"tool_response":{"stdout":"3 passed in 0.02s","stderr":"","interrupted":false}}'
claim '{"hook_event_name":"Stop","session_id":"demo6","cwd":"'"$repo"'","stop_hook_active":false,"last_assistant_message":"All tests pass."}'
