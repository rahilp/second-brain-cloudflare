#!/usr/bin/env bash
# Installs, upgrades, checks or removes the Second Brain extension for Pi.
#
#   bash install.sh https://your-worker.workers.dev your-token   install or upgrade
#   bash install.sh                                              reuse ~/.config/second-brain/config.json, or prompt
#   bash install.sh --check                                      prove the extension reaches the Worker
#   bash install.sh --uninstall                                  remove only our extension link
#
# Pi loads every directory under ~/.pi/agent/extensions (or $PI_CODING_AGENT_DIR/extensions) automatically.
# The installer links this checkout there instead of editing Pi's settings:
# no JSON rewrite, no risk to unrelated settings, and `git pull` updates the
# extension in place. On Windows, install.ps1 uses a junction for the same reason.
#
# Credentials go to ~/.config/second-brain/config.json, the same file the CLI,
# the desktop app and every other hook adapter already use. The token is never
# written into Pi's config. Passing it as an installer argument can leave it in
# shell history, so after the first install, run this with no arguments to
# reuse the existing file.
#
# The extension file is index.js and the two bridge scripts are Node/CommonJS;
# Pi runs on Node, and the bridges run in short-lived child processes so a
# failed request never marks the Pi process itself as failing.

set -euo pipefail

HOOKS_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_DIR="$HOME/.config/second-brain"
CONFIG_FILE="$CONFIG_DIR/config.json"
PI_AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
EXTENSIONS_DIR="$PI_AGENT_DIR/extensions"
TARGET="$EXTENSIONS_DIR/second-brain"
# SECOND_BRAIN_NODE: absolute path to a node binary, for a computer where node
# is not on PATH (the desktop app's private runtime). It runs this installer's
# own steps, and is saved as "node" in Pi's second-brain.json so the
# extension's bridge scripts use it too. Unset = the Node Pi itself runs on.
NODE_BIN="${SECOND_BRAIN_NODE:-node}"

MODE="install"
case "${1:-}" in
  --check) MODE="check"; shift ;;
  --uninstall) MODE="uninstall"; shift ;;
  -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
esac

if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
  echo "Error: Node.js is required to run the extension's bridge scripts." >&2
  exit 1
fi

if [[ "$MODE" == "check" ]]; then
  NODE_USE_ENV_PROXY="${NODE_USE_ENV_PROXY:-1}" exec "$NODE_BIN" "$HOOKS_DIR/check.cjs"
fi

if [[ "$MODE" == "install" ]]; then
  WORKER_URL="${1:-}"
  TOKEN="${2:-}"
  if [[ -z "$WORKER_URL" && -z "$TOKEN" && -f "$CONFIG_FILE" ]]; then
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
    WORKER_URL="$WORKER_URL" TOKEN="$TOKEN" CONFIG_FILE="$CONFIG_FILE" "$NODE_BIN" - <<'NODEEOF'
const fs = require('fs');
const { WORKER_URL, TOKEN, CONFIG_FILE } = process.env;
let existing = {};
try { existing = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) || {}; } catch {}
const next = { ...existing, workerUrl: WORKER_URL, authToken: TOKEN };
const tmp = `${CONFIG_FILE}.tmp-${process.pid}`;
fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
fs.renameSync(tmp, CONFIG_FILE);
NODEEOF
    chmod 600 "$CONFIG_FILE"
    echo "Wrote $CONFIG_FILE (mode 600)"
  fi
fi

mkdir -p "$EXTENSIONS_DIR"

# A symlink under our name is ours only when it resolves to a package called
# second-brain-pi. A dangling link is deliberately not assumed to be ours:
# removing an unknown link is worse than asking the person to remove it.
is_our_link() {
  [[ -L "$TARGET" ]] || return 1
  [[ -e "$TARGET/package.json" ]] || return 1
  grep -Eq '"name"[[:space:]]*:[[:space:]]*"second-brain-pi"' "$TARGET/package.json" 2>/dev/null
}

is_our_copy() {
  [[ -d "$TARGET" ]] && grep -Eq '"name"[[:space:]]*:[[:space:]]*"second-brain-pi"' "$TARGET/package.json" 2>/dev/null
}

if [[ "$MODE" == "uninstall" ]]; then
  if is_our_link || is_our_copy; then
    rm -rf "$TARGET"
    echo "Removed $TARGET"
  elif [[ -e "$TARGET" || -L "$TARGET" ]]; then
    echo "Refusing to remove $TARGET: it is not a Second Brain extension (or the link is dangling)." >&2
    exit 1
  else
    echo "Nothing to remove at $TARGET."
  fi
  echo "Done. Credentials in $CONFIG_FILE were left in place."
  exit 0
fi

if is_our_link || is_our_copy; then
  # Replace an older install (link or copy); the checkout is the source of truth.
  rm -rf "$TARGET"
elif [[ -e "$TARGET" || -L "$TARGET" ]]; then
  echo "Refusing to replace $TARGET: it is not a Second Brain extension (or the link is dangling)." >&2
  exit 1
fi

ln -s "$HOOKS_DIR" "$TARGET"

if [[ -n "${SECOND_BRAIN_NODE:-}" ]]; then
  # Pi may run on a Node that is not the desktop app's private runtime.
  PI_AGENT_DIR="$PI_AGENT_DIR" "$NODE_BIN" "$HOOKS_DIR/set-node.cjs"
fi

if [[ ! -f "$TARGET/index.js" ]]; then
  echo "Error: $TARGET/index.js is missing after linking. Check permissions and re-run." >&2
  exit 1
fi

echo "Done. Second Brain extension installed for Pi."
echo "  extension: $TARGET -> $HOOKS_DIR"
echo "  recall:    once before a session's first model call, again after compaction"
echo "  capture:   after a quiet period, when a session compacts, and on shutdown"
echo
echo "Reload Pi with /reload (or restart it) so the extension loads."
echo "Verify with: bash $HOOKS_DIR/install.sh --check"
