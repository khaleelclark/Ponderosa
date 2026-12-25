#!/usr/bin/env bash
set -u

if [ "$#" -ne 1 ] || [ ! -f "$1" ]; then
  printf '%s\n' 'Usage: ponderosa-playwright path/to/task.mjs' >&2
  exit 2
fi

node=$(command -v node) || { printf '%s\n' 'Agent Playwright needs Node in this harness.' >&2; exit 1; }
script=$(realpath -- "$1") || exit 1
runtime=$(dirname "$(readlink -f -- "$0")")
if [ ! -x "$runtime/supervisor" ]; then
  printf '%s\n' 'Agent Playwright runtime is unavailable in this harness.' >&2
  exit 1
fi

# Use the harness's temporary directory and keep Unix socket paths short.
work=$(mktemp -d -- "${TMPDIR:-/tmp}/pwp.XXXXXXXX" 2>/dev/null) || {
  printf '%s\n' 'Agent Playwright temporary storage is unavailable in this harness.' >&2
  exit 1
}
export TMPDIR="$work" TMP="$work" TEMP="$work"
unset PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH PLAYWRIGHT_NODEJS_PATH

status=0
"$runtime/supervisor" "$$" "$node" "$runtime/task.mjs" "$script" &
supervisor=$!
stop() {
  trap '' HUP INT TERM
  kill -TERM "$supervisor" 2>/dev/null || true
  wait "$supervisor"
  status=$?
}
trap stop HUP INT TERM
wait "$supervisor" || {
  wait_status=$?
  # A trapped wait may return its signal rather than the supervisor's exit.
  if [ "$status" -eq 0 ]; then status=$wait_status; fi
}
if [ "$status" -eq 125 ]; then
  printf '%s\n' 'Agent Playwright could not verify process teardown. Temporary state was retained.' >&2
else
  rm -r -- "$work" || exit 1
fi
exit "$status"
