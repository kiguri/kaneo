#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"

if [[ -f "$ROOT_DIR/.env" ]]; then
  set -a
  # shellcheck source=/dev/null
  source "$ROOT_DIR/.env"
  set +a
fi

if [[ -f "$SCRIPT_DIR/kaneo.env" ]]; then
  set -a
  # shellcheck source=/dev/null
  source "$SCRIPT_DIR/kaneo.env"
  set +a
fi

export KANEO_API_URL="${KANEO_API_URL:-http://127.0.0.1:${KANEO_PORT:-15173}/api}"

NPX_BIN="$(command -v npx || true)"
if [[ -z "$NPX_BIN" && -d "$HOME/.nvm/versions/node" ]]; then
  NPX_BIN="$(ls -1d "$HOME/.nvm/versions/node"/*/bin/npx 2>/dev/null | sort -V | tail -n1 || true)"
fi
if [[ -z "$NPX_BIN" ]]; then
  echo "npx not found in PATH or ~/.nvm" >&2
  exit 1
fi

export PATH="$(dirname "$NPX_BIN"):$PATH"
exec "$NPX_BIN" -y @kaneo/mcp serve
