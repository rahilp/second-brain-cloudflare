# Pi extension

Connects a [Pi](https://pi.dev) coding-agent session to your Second Brain: recall
before the first model call, re-inject after compaction, and save the
conversation when the session goes quiet, compacts, or ends.

Pi loads extensions as in-process modules with lifecycle events, so this is a
native extension instead of a stdin/stdout hook adapter. The bridge scripts call
the same `integrations/agent-hooks-core/core.js` every other adapter uses.

If you only want the memory tools (`remember`, `recall`, `brief`, ...), connect
the MCP endpoint and skip this extension. The extension adds the automatic reads
and writes MCP cannot do on its own.

## What it does

| Pi event                                       | Action                                                                       |
| ---------------------------------------------- | ---------------------------------------------------------------------------- |
| `before_agent_start` (first call of a session) | `GET /recall` for this project, added to the system prompt sections          |
| `before_agent_start` after `session_compact`   | re-emits the cached block, or recalls again if nothing was cached            |
| `message_end` (user turn)                      | records the user turn and cancels any pending quiet-period timer             |
| `agent_settled`                                | saves every N user turns (when configured) and starts the quiet-period timer |
| Quiet period reached                           | reads the session's user turns and calls `POST /capture`                     |
| `session_compact`                              | captures the transcript compaction is about to replace                       |
| `session_shutdown`                             | flushes the remaining turns, bounded by a short budget                       |

Captures are skipped when the conversation is too thin (at least one
40-character user turn and 200 characters total), when the same turns were
already captured, or when the Worker is unreachable. Failed uploads stay in the
shared retry spool. `<private>...</private>` is removed before a turn is sent.
Captures are labelled `pi session` in the dashboard.

## Install

```bash
bash install.sh https://your-worker.workers.dev your-token   # install or upgrade
bash install.sh                                              # reuse ~/.config/second-brain/config.json, or prompt
bash install.sh --check                                      # prove the extension reaches the Worker
bash install.sh --uninstall                                  # remove only our extension link
```

PowerShell, for Windows without Git Bash:

```powershell
.\install.ps1 -WorkerUrl https://your-worker.workers.dev -Token your-token
.\install.ps1            # reuse existing credentials, or prompt
.\install.ps1 -Check
.\install.ps1 -Uninstall
```

The installer writes credentials to `~/.config/second-brain/config.json` (mode
600), the file every adapter shares, then links this checkout into
`~/.pi/agent/extensions/second-brain` (`$PI_CODING_AGENT_DIR/extensions` when
that variable is set), which Pi loads automatically. `git pull` updates it in
place. The bridge scripts run outside Pi's host, so they need Node.js 18 or
newer: on `PATH`, or named by `"node"` in the configuration, or by
`SECOND_BRAIN_NODE` when running the installer.

Restart Pi (or start a new session) after installing.

## Configuration

Create `~/.pi/agent/second-brain.json` or `second-brain.jsonc` (same names under
`$PI_CODING_AGENT_DIR` when set):

```jsonc
{
  "recall": true, // inject project context before the first model call
  "capture": true, // save conversations
  "recallTimeoutMs": 3000,
  "captureTimeoutMs": 25000,
  "captureIdleSeconds": 90, // quiet period before an idle capture; 0 disables
  "captureEveryNTurns": 0, // also save every N user turns; 0 saves on idle/end only
  "workspace": "personal", // "personal" (default) or "company" on a team brain
  "debug": false,
  "node": "/absolute/path/to/node",
}
```

Environment overrides: `SECOND_BRAIN_PI_RECALL`,
`SECOND_BRAIN_PI_CAPTURE`, `SECOND_BRAIN_PI_RECALL_TIMEOUT_MS`,
`SECOND_BRAIN_PI_CAPTURE_TIMEOUT_MS`, `SECOND_BRAIN_PI_CAPTURE_IDLE_SECONDS`,
`SECOND_BRAIN_PI_CAPTURE_EVERY_N_TURNS`, `SECOND_BRAIN_PI_DEBUG`,
`SECOND_BRAIN_NODE`. The existing `SECOND_BRAIN_URL`, `SECOND_BRAIN_TOKEN`,
`SECOND_BRAIN_WORKSPACE` and `SECOND_BRAIN_HOOK_RECALL` /
`SECOND_BRAIN_HOOK_CAPTURE` variables work as for every other adapter.

## What is not supported

- **Per-prompt recall.** Recall runs once per session and after compaction; use
  the MCP `recall` tool for query-specific mid-conversation searches.
- **Tools.** Use the MCP server; this extension registers no tools.

## Troubleshooting

**Recall is empty or fails.** Run `bash install.sh --check`; it tests the
credentials and prints the block recall would inject. A 401 means the token in
`~/.config/second-brain/config.json` is wrong.

**Nothing is captured.** Set `"debug": true` and watch Pi's log. Captures also
require Worker 3.0 or newer, and the shared config's `workerUrl` must be the
Worker origin, not the `/mcp` URL.

## Privacy

- Only the user turns about to be captured are sent, after removing `<private>`
  blocks and redacting high-confidence secret shapes in the shared core.
- Assistant text, tool calls, and tool output are not sent.
- The token stays in `~/.config/second-brain/config.json`; the bridge child
  reads it from there.
- The extension talks only to the Worker URL in that config.
