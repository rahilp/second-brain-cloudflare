# OpenCode plugin

Connects an [OpenCode](https://opencode.ai) V2 session to your Second Brain:
recall before the first model call, and save the conversation when the session
goes quiet or ends.

OpenCode plugins are in-process TypeScript modules with lifecycle hooks, not
per-event scripts on stdin/stdout. That is why this integration is a plugin
instead of a `session-start.js` / `session-end.js` adapter like the Claude Code,
Codex, Cursor, Copilot and Gemini ones. The Worker contract is unchanged: the
plugin's bridge scripts call the same `integrations/agent-hooks-core/core.js`
every other adapter uses.

If you only want the memory tools (`remember`, `recall`, `brief`, ...), connect
the MCP endpoint and skip this plugin. The plugin adds the automatic reads and
writes MCP cannot do on its own.

## What it does

| OpenCode event                                                                         | Action                                                                                       | Cost                                                                                 |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| First `context` hook of a session                                                      | `GET /recall` and `GET /brief` for this project, appended to the model call's system context | one recall + one brief, capped at 3 s, plus a short session lookup on the first call |
| `context` after a compaction                                                           | re-emits the block cached at session start, or recalls again if nothing was cached           | zero when cached                                                                     |
| `session.execution.succeeded` / `.failed`                                              | starts the quiet-period timer (90 s by default), cancelled by the next prompt                | no request until it fires                                                            |
| `session.idle` (when the host publishes it)                                            | starts the same quiet-period timer                                                           | no request until it fires                                                            |
| Quiet period reached                                                                   | reads the session's user turns and calls `POST /capture`                                     | one capture per changed conversation                                                 |
| `session.execution.interrupted`, `session.deleted`, `location.shutdown`, plugin unload | capture the remaining turns, bounded by a short shutdown budget                              | one capture per changed conversation                                                 |
| `session.compaction`                                                                   | captures the transcript that compaction is about to replace                                  | one capture, best effort                                                             |
| Every model call                                                                       | adds nothing once the session has its block                                                  | no request                                                                           |

A capture is skipped when the conversation is too thin (the same threshold every
other adapter uses: at least one 40-character user turn and 200 characters
total), when the same turns were already captured, or when the Worker is not
reachable. Failed uploads are kept in the shared retry spool and retried by the
next capture.

`<private>...</private>` is removed before a turn is sent. A turn that is
entirely private is dropped. A subagent session (a `parentID` on its session) is
skipped for recall and capture by default.

## Install

```bash
bash install.sh https://your-worker.workers.dev your-token   # install or upgrade
bash install.sh                                              # reuse ~/.config/second-brain/config.json, or prompt
bash install.sh --check                                      # prove the plugin reaches the Worker
bash install.sh --uninstall                                  # remove only our plugin link
```

PowerShell, for Windows without Git Bash:

```powershell
.\install.ps1 -WorkerUrl https://your-worker.workers.dev -Token your-token
.\install.ps1            # reuse existing credentials, or prompt
.\install.ps1 -Check
.\install.ps1 -Uninstall
```

The installer writes credentials to `~/.config/second-brain/config.json` (mode
600), the same file the CLI, the desktop app and every other adapter share. It
then links this checkout into OpenCode's plugin directory
(`~/.config/opencode/plugins/second-brain`, or `$XDG_CONFIG_HOME/opencode/plugins`
when that variable is set), which OpenCode loads automatically. It does not edit
`opencode.json(c)`, so unrelated settings and comments are untouched. `git pull`
updates the plugin in place. The bridge scripts run outside OpenCode's Bun host,
so they need Node.js 18 or newer: on `PATH`, or named by `"node"` in the plugin's
configuration. Running the installer with `SECOND_BRAIN_NODE=/absolute/path/to/node`
uses that node for the install and records it as `"node"` in
`second-brain.json` (a `second-brain.jsonc` is left as it is). The desktop app
does this with its own private Node.js on a computer that has none.
On Windows that is its `sb-node.exe` launcher in `%LOCALAPPDATA%\SecondBrain\bin`:
the same path every other hook installer registers. OpenCode starts the bridge
with that path directly, with no shell, so quoting does not matter here.

Reload OpenCode with `/reload`, or restart it, after installing. Config changes
inside OpenCode apply live; plugin setup does not rerun until a reload.

Verify the plugin loaded:

```bash
opencode plugin list
```

You should see `second-brain` with a `local` version and the checkout path.

## Connect the MCP tools

The plugin does not register tools. OpenCode's MCP client gets the full Second
Brain tool set from the Worker:

```bash
opencode mcp add second-brain --global --url https://YOUR-WORKER-URL/mcp
```

OpenCode opens a browser for the OAuth sign-in on first use. Add
`?client=opencode` to the URL if you want the dashboard to name the client that
made each change.

If you prefer a static token instead of OAuth:

```jsonc
{
  "mcp": {
    "servers": {
      "second-brain": {
        "type": "remote",
        "url": "https://YOUR-WORKER-URL/mcp?client=opencode",
        "headers": {
          "Authorization": "Bearer {file:~/.config/opencode/second-brain-token}",
        },
      },
    },
  },
}
```

The plugin's own credentials are read from the shared config file, so the token
never needs to appear in OpenCode's config for recall or capture.

For the agent to use the tools proactively, paste
[`AI_Instructions/OPENCODE_INSTRUCTIONS.md`](../../AI_Instructions/OPENCODE_INSTRUCTIONS.md)
into your global `~/.config/opencode/AGENTS.md` or a project `AGENTS.md`.

## Configuration

Create `~/.config/opencode/second-brain.json` or `second-brain.jsonc` (or the
same names under `$XDG_CONFIG_HOME/opencode`). The file is read when the plugin
loads; `/reload` applies changes. Options can also be passed through the object
form in `opencode.json(c)` if you load the plugin by path instead of the
automatic link.

```jsonc
{
  "recall": true, // inject project context before the first model call
  "capture": true, // save conversations
  "recallTimeoutMs": 3000, // cap for the first recall; the hook waits on it
  "captureTimeoutMs": 25000, // cap for one capture child process
  "captureIdleSeconds": 90, // quiet period before an idle capture; 0 disables
  "captureEveryNTurns": 0, // also save every N user turns; 0 saves only on idle/end
  "captureSubagents": false, // recall and capture child sessions
  "recallSubagents": false,
  "workspace": "personal", // "personal" (default) or "company" on a team brain
  "debug": false, // log recall/capture decisions to the OpenCode server log
  "node": "/absolute/path/to/node", // optional; otherwise node from PATH
}
```

Environment overrides, useful for a one-off session:

| Variable                                         | Effect                                |
| ------------------------------------------------ | ------------------------------------- |
| `SECOND_BRAIN_OPENCODE_RECALL=0`                 | disable recall injection              |
| `SECOND_BRAIN_OPENCODE_CAPTURE=0`                | disable session capture               |
| `SECOND_BRAIN_OPENCODE_CAPTURE_SUBAGENTS=true`   | include subagent sessions             |
| `SECOND_BRAIN_OPENCODE_RECALL_SUBAGENTS=true`    | inject context into subagent sessions |
| `SECOND_BRAIN_OPENCODE_CAPTURE_IDLE_SECONDS=300` | change the quiet period               |
| `SECOND_BRAIN_OPENCODE_CAPTURE_EVERY_N_TURNS=6`  | periodic saves in long sessions       |
| `SECOND_BRAIN_OPENCODE_DEBUG=1`                  | verbose logs                          |
| `SECOND_BRAIN_NODE=/absolute/path/to/node`       | run the bridge scripts with that node |

The existing `SECOND_BRAIN_URL`, `SECOND_BRAIN_TOKEN`, `SECOND_BRAIN_WORKSPACE`
and `SECOND_BRAIN_HOOK_RECALL` / `SECOND_BRAIN_HOOK_CAPTURE` variables work the
same way they do for every other adapter.

## Why the quiet period exists

OpenCode V2 does not have a `SessionEnd` event that fires reliably when a person
is done with a conversation. Sessions usually survive until the app exits, and
`session.deleted` only fires when someone deletes one. The plugin therefore uses
three signals:

1. **Quiet period:** a completed execution (`session.execution.succeeded` or
   `.failed`) starts a timer; the next prompt or execution cancels it. When it
   fires, the conversation has been inactive long enough that saving it is
   useful. Current OpenCode V2 releases declare `session.idle` but do not
   publish it; the plugin still handles it when a host does.
2. **End signals:** `session.execution.interrupted` (including inactivity and
   shutdown), `session.deleted`, `location.shutdown` (which also fires on a
   config reload), and plugin unload flush whatever is left. These are
   best-effort: a process killed with SIGTERM or Ctrl+C may not run plugin
   cleanup, so the quiet period after each completed execution is the primary
   path.
3. **Compaction:** the transcript being summarized is captured before OpenCode
   replaces it.

A long session can therefore produce more than one capture. The Worker's
duplicate detection and the plugin's digest check keep repeated idle events from
sending the same turns twice.

## What is not supported

- **OpenCode V1.** The plugin uses the V2 `session.hook` / event API. V1 has a
  different plugin API and is not loaded by this package.
- **Headless detection.** OpenCode V2 gives plugins no per-session signal for
  `opencode run`, so a headless run is treated like an interactive session.
  Set `SECOND_BRAIN_OPENCODE_CAPTURE=0` for a run you do not want captured.
- **Per-prompt recall.** Recall runs once per session and after compaction, not
  before every prompt. Use the MCP `recall` tool when you need a query-specific
  search mid-conversation.
- **Tools.** Use the MCP server. This plugin registers no tools on purpose, so
  there is one tool surface and one OAuth connection to manage.

## Troubleshooting

**The plugin did not load.** Run `opencode plugin list`; `second-brain` should
be there. If it is not, check that
`~/.config/opencode/plugins/second-brain/index.js` exists and that
`OPENCODE_CONFIG_DIR` does not point somewhere else.

**Recall is empty or fails.** Run `bash install.sh --check`. It tests the
credentials and prints the block recall would inject. A 401 means the token in
`~/.config/second-brain/config.json` is wrong; re-run the installer. Behind a
corporate proxy, the plugin sets `NODE_USE_ENV_PROXY=1` for its bridge children
so Node's built-in `fetch` honors `HTTPS_PROXY`; `--check` does the same.

**Capture does nothing.** Set `"debug": true` in
`~/.config/opencode/second-brain.json`, reload, and watch the server log:

```bash
tail -f ~/.local/share/opencode/log/opencode.log
```

Captures also require Worker 3.0 or newer. The shared config's `workerUrl` must
be the Worker origin, not the `/mcp` URL.

**Windows.** `install.ps1` creates a directory junction. If that is not allowed
on the filesystem, it copies the plugin and the shared core into the plugins
directory; re-run the installer after `git pull` to refresh the copy.

## Privacy

- The plugin sends only the user turns it is about to capture, after removing
  `<private>` blocks and redacting high-confidence secret shapes in the shared
  core.
- Assistant text, tool calls, and tool output are not sent.
- The token stays in `~/.config/second-brain/config.json`; the bridge child
  reads it from that file. The plugin never puts it in the OpenCode config.
  Passing a token as an installer argument can leave it in shell history, so
  after the first install, run the installer with no arguments to reuse the
  existing file.
- The plugin talks only to the Worker URL in that config.
