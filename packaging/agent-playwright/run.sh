#!/bin/bash
set -u

if [ "$#" -ne 1 ] || [ ! -f "$1" ]; then
  printf '%s\n' 'Usage: ponderosa-playwright path/to/task.mjs' >&2
  exit 2
fi

script=$(/usr/bin/realpath -- "$1") || exit 1
runtime=$(/usr/bin/dirname "$(/usr/bin/readlink -f -- "$0")")
case "$runtime" in
  */agent-playwright/lib/ponderosa-agent-playwright)
    node="$runtime/../../../runtime/node"
    if [ ! -f "$node" ] || [ ! -x "$node" ]; then
      printf '%s\n' 'Agent Playwright needs the installed package Node executable.' >&2
      exit 1
    fi
    ;;
  *)
    node=$(command -v node) || { printf '%s\n' 'Agent Playwright needs Node in this harness.' >&2; exit 1; }
    ;;
esac
if [ ! -x "$runtime/supervisor" ]; then
  printf '%s\n' 'Agent Playwright runtime is unavailable in this harness.' >&2
  exit 1
fi

unset PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH PLAYWRIGHT_NODEJS_PATH NODE_OPTIONS NODE_PATH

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
if [ "$status" -ge 128 ]; then
  printf 'Agent Playwright supervisor %s was lost. Process custody is unresolved. Temporary state was retained.\n' "$supervisor" >&2
  exit 125
fi
exit "$status"
