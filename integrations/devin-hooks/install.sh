#!/usr/bin/env bash
# Installs, upgrades, checks or removes the Second Brain hooks in Devin's user
# configuration (($XDG_CONFIG_HOME or ~/.config)/devin/config.json).
#
#   bash install.sh https://your-worker.workers.dev your-token   install or upgrade
#   bash install.sh                                              reuse ~/.config/second-brain/config.json, or prompt
#   bash install.sh --check                                      prove the hooks reach the Worker
#   bash install.sh --uninstall                                  remove only our entries
#
# Credentials go to ~/.config/second-brain/config.json (the same file the CLI,
# the desktop app and every other adapter already use), never into Devin's
# config or the hook command line. The merge is strict-JSON only: Devin accepts
# JSONC, but this installer refuses a commented/trailing-comma config rather
# than discarding the user's comments. On Windows use install.ps1, which reads
# %APPDATA%\devin\config.json.

set -euo pipefail

HOOKS_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_DIR="$HOME/.config/second-brain"
CONFIG_FILE="$CONFIG_DIR/config.json"
# SECOND_BRAIN_NODE: absolute path to a node binary, for a computer where node
# is not on PATH (the desktop app's private runtime). It runs this installer's
# own steps and is written into the registered hook command. Unset = `node`.
NODE_BIN="${SECOND_BRAIN_NODE:-node}"
# The platform default config path is merge-config.js's own job; only an
# explicit override is passed down.
DEVIN_CONFIG="${DEVIN_CONFIG_FILE:-}"

MODE="install"
case "${1:-}" in
  --check) MODE="check"; shift ;;
  --uninstall) MODE="uninstall"; shift ;;
  -h|--help) sed -n '2,15p' "$0"; exit 0 ;;
esac

if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
  echo "Error: Node.js is required to run the hook scripts." >&2
  exit 1
fi

if [[ "$MODE" == "check" ]]; then
  NODE_USE_ENV_PROXY="${NODE_USE_ENV_PROXY:-1}" exec "$NODE_BIN" "$HOOKS_DIR/check.js"
fi

if [[ "$MODE" == "install" ]]; then
  WORKER_URL="${1:-}"
  TOKEN="${2:-}"
  CREDENTIALS_USABLE=""
  if [[ -f "$CONFIG_FILE" ]] && "$NODE_BIN" "$HOOKS_DIR/write-credentials.js" --validate "$CONFIG_FILE" 2>/dev/null; then
    CREDENTIALS_USABLE=1
  fi
  if [[ -z "$WORKER_URL" && -z "$TOKEN" && -n "$CREDENTIALS_USABLE" ]]; then
    echo "Using credentials from $CONFIG_FILE"
  else
    if [[ -z "$WORKER_URL" || -z "$TOKEN" ]]; then
      if [[ ! -t 0 ]]; then
        echo "Usage: bash install.sh <worker-url> <auth-token>   (no TTY to prompt on)" >&2
        exit 2
      fi
      [[ -z "$WORKER_URL" ]] && read -rp "Enter your Second Brain worker URL (e.g. https://your-worker.workers.dev): " WORKER_URL
      [[ -z "$TOKEN" ]] && { read -rsp "Enter your AUTH_TOKEN: " TOKEN; echo; }
    fi
    while [[ "$WORKER_URL" == */ ]]; do WORKER_URL="${WORKER_URL%/}"; done
    if [[ ! "$WORKER_URL" =~ ^https?:// ]]; then
      echo "Error: worker URL must start with http:// or https://" >&2
      exit 1
    fi
    mkdir -p "$CONFIG_DIR"
    WORKER_URL="$WORKER_URL" TOKEN="$TOKEN" CONFIG_FILE="$CONFIG_FILE" "$NODE_BIN" "$HOOKS_DIR/write-credentials.js"
    chmod 600 "$CONFIG_FILE" 2>/dev/null || true
    echo "Wrote $CONFIG_FILE (mode 600)"
  fi
fi

# Without an explicit DEVIN_CONFIG_FILE the platform default is resolved by
# merge-config.js itself, so the path logic lives in exactly one place.
MERGE_ARGS=(--hooks-dir "$HOOKS_DIR" --mode "$MODE")
if [[ -n "${DEVIN_CONFIG_FILE:-}" ]]; then
  MERGE_ARGS=(--file "$DEVIN_CONFIG" "${MERGE_ARGS[@]}")
fi
"$NODE_BIN" "$HOOKS_DIR/merge-config.js" "${MERGE_ARGS[@]}"

if [[ "$MODE" == "uninstall" ]]; then
  # Plaintext prompts staged for capture must not outlive the integration.
  # The capture spool is left alone instead: those are sessions the user
  # already chose to save, waiting for a retry — deleting them would lose data.
  # A failure prints its own warning with the path; uninstall still succeeds.
  "$NODE_BIN" "$HOOKS_DIR/prompt-store.js" --remove-store || true
  echo "Done. Credentials in $CONFIG_FILE were left in place."
  exit 0
fi

echo
echo "Done. Second Brain hooks installed for Devin CLI/Desktop."
echo "  SessionStart:      recalls project context before the first local turn"
echo "  UserPromptSubmit:  stores sanitized user turns locally (no network)"
echo "  SessionEnd:        saves the session excerpt (needs Worker 3.0+)"
echo
echo "Restart open Devin sessions so they load the new hooks."
echo "Verify with: bash $HOOKS_DIR/install.sh --check"
echo "Connect MCP tools with: devin mcp add -s user second-brain <your-worker>/mcp && devin mcp login second-brain"
