#!/usr/bin/env bash
set -euo pipefail

venv="$RUNNER_TEMP/chroma"
models="$RUNNER_TEMP/memory-models"
python3 -m venv "$venv"
# The 1.4.1 Python distribution provides the Chroma 1.3.1 launcher.
"$venv/bin/python" -m pip install 'chromadb==1.4.1'
"$venv/bin/python" -m pip check
version="$("$venv/bin/chroma" --version)"
if [[ "$version" != 'chroma 1.3.1' ]]; then
  printf 'Expected chroma 1.3.1, got %s\n' "$version" >&2
  exit 1
fi
printf '%s\n' "$version"
node apps/server/node_modules/@local-memory/mcp-node-private/scripts/install-models.mjs "$models"

# Publish both values together and preserve any earlier entries for this step.
if [[ -L "$GITHUB_ENV" || ( -e "$GITHUB_ENV" && ! -f "$GITHUB_ENV" ) ]]; then
  printf 'Expected a regular GitHub environment file: %s\n' "$GITHUB_ENV" >&2
  exit 1
fi
output="$(mktemp -- "$GITHUB_ENV.XXXXXX")"
trap 'rm -f -- "$output"' EXIT
if [[ -f "$GITHUB_ENV" ]]; then
  cat -- "$GITHUB_ENV" > "$output"
fi
if [[ -s "$output" ]]; then
  trailing_newlines="$(tail -c 1 -- "$output" | wc -l)"
  if (( trailing_newlines == 0 )); then
    printf '\n' >> "$output"
  fi
fi
printf 'PONDEROSA_TEST_CHROMA_BIN=%s\nPONDEROSA_TEST_MEMORY_MODEL_DIR=%s\n' \
  "$venv/bin/chroma" "$models" >> "$output"
mv -fT -- "$output" "$GITHUB_ENV"
