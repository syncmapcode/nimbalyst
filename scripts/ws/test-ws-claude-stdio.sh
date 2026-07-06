#!/bin/bash
# Verifies that `ws claude` keeps stdout byte-clean for the Claude Agent SDK's
# stream-json protocol (Nimbalyst ws-mode preflight; see
# nimbalyst-local/plans/ws-integration-notes.md, risk 1).
#
# Run ON THE HOST (ws + msb required), from inside any ws worktree:
#   bash scripts/ws/test-ws-claude-stdio.sh
#
# What it checks:
#   1. `ws up` succeeds (boot chatter is allowed here — Nimbalyst's shim runs
#      `ws up` separately with stdout redirected to stderr before `ws claude`).
#   2. `ws claude -p ... --output-format stream-json` with stdin/stdout as
#      pipes (non-TTY, exactly how the SDK spawns the CLI) emits ONLY valid
#      JSON lines on stdout.
set -u

command -v ws >/dev/null || { echo "FAIL: ws not on PATH (run this on the host)"; exit 1; }

echo "--- step 1: ws up (boot output below is expected and harmless)"
if ! ws up; then
  echo "FAIL: ws up failed"
  exit 1
fi

echo "--- step 2: non-TTY stream-json round trip"
out=$(mktemp)
err=$(mktemp)
trap 'rm -f "$out" "$err"' EXIT

# stdin from a pipe, stdout/stderr to files -> non-TTY on all fds, like SDK spawn
printf '' | ws claude -p "Reply with exactly: ok" \
  --output-format stream-json --verbose \
  >"$out" 2>"$err"
status=$?

echo "--- exit status: $status"
echo "--- stderr (informational, allowed to be noisy):"
sed 's/^/    /' "$err" | head -40

bad=0
lineno=0
while IFS= read -r line; do
  lineno=$((lineno + 1))
  [ -z "$line" ] && continue
  if ! printf '%s' "$line" | python3 -c 'import json,sys; json.load(sys.stdin)' 2>/dev/null; then
    echo "NON-JSON LINE $lineno ON STDOUT: $line"
    bad=1
  fi
done < "$out"

total=$(wc -l < "$out")
echo "--- stdout: $total lines"
if [ "$status" -ne 0 ]; then
  echo "FAIL: ws claude exited $status"
  exit 1
elif [ "$total" -eq 0 ]; then
  echo "FAIL: no output on stdout"
  exit 1
elif [ "$bad" -ne 0 ]; then
  echo "FAIL: stdout is not byte-clean stream-json — Nimbalyst ws-mode needs a"
  echo "      ws-side clean-exec fix (e.g. suppress console replay for non-TTY exec)"
  exit 1
else
  echo "PASS: stdout is clean stream-json; ws-mode shim approach is viable"
fi
