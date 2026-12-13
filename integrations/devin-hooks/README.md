# Devin CLI / Devin Desktop hooks

Hooks that connect a Devin session to your Second Brain: one recall at the
start, and one capture when the session ends. They cover the Devin CLI and
the Devin Local agent in Devin Desktop, which share the same agent harness,
user config and hooks.

They are independent of the MCP server. **For recall you can rely on, also
connect the MCP server and let the model call its `recall` tool** (see
[Devin Instructions](../../AI_Instructions/DEVIN_INSTRUCTIONS.md)).
The session-start hook is a head start, not a guarantee.

## What the hooks do

| Event | Runs on | Action | Cost |
|---|---|---|---|
| `SessionStart` | every new local session | `GET /recall` and `GET /brief` for this project, prints `hookSpecificOutput.additionalContext`, then retries up to 2 kept captures in what is left of the 3 s cap | one recall + one brief, capped at 3 s |
| `UserPromptSubmit` | every user prompt | stores a sanitized copy of the prompt in a bounded local directory, on this computer only | no request, no output |
| `SessionEnd` | the local session ends | `POST /capture` with the last few stored user turns, then deletes the local prompt store | one capture per session |

### Recall: a blocking start, locally

Devin's hook documentation (https://docs.devin.ai/cli/extensibility/hooks,
checked 2026-10) says a local `SessionStart` fires before the first turn and
the agent waits for it, and that context is injected through stdout shaped as
`{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"…"}}`.
That is exactly what `session-start.js` prints — nothing when recall returns
nothing, so an empty result never becomes a stray JSON line in the
conversation. `source: "resume"` is the one documented source skipped: a
resumed session already carries its earlier context.

The project name comes from the `DEVIN_PROJECT_DIR` environment variable,
never from the directory the hook runs in.

### Capture: why there is a prompt store

Unlike Cursor, Devin exposes **no transcript path** to hooks: `SessionEnd`
carries only a `reason` plus the common ids, and the on-disk session database
is private and undocumented. So `UserPromptSubmit` — which does carry the
typed `prompt` — keeps a sanitized copy of each user turn in
`~/.cache/second-brain/devin-prompts/<session>/` (0600 files in 0700
directories on POSIX — on Windows the mode bits do not exist and privacy comes
from the user-profile ACL on the cache directory instead — written to a
temporary name and renamed into place, symlinks refused), and `SessionEnd`
sends one capture built from the last few of them. With `$XDG_CACHE_HOME` set
the store follows it; on Windows the default is `%USERPROFILE%\.cache`.

The store is deliberately small and self-cleaning:

- at most 6 turns per session, 8000 characters per turn, 64 KB per session;
- `prompt_id` (rotated by Devin on every user prompt) dedupes a duplicated
  delivery of the same turn;
- secrets are redacted **before** anything is written, with the same scanner
  the capture path uses, plus your configured token;
- text that looks like injected context rather than typing (tag-like markup
  such as `<user_query>`, instruction-file headers) is dropped whole;
- directories older than 7 days are swept as orphaned, both at session start
  and on each prompt — a session that never fired `SessionEnd` cannot
  accumulate plaintext forever, even with capture disabled;
- `SessionEnd` deletes the store after the capture attempt, because a spooled
  capture body already contains everything a retry needs;
- uninstalling removes the whole store outright (the capture spool is left
  alone instead: those are sessions you already chose to save, waiting for a
  retry).

`UserPromptSubmit` fires for every keystroke-submitted prompt, so it makes
**no network request and prints nothing** — this is pinned by
`test/budget/hooks-per-prompt-guard.test.ts`.

## What is not supported

- **Cloud sessions.** Cloud sessions don't fire `SessionEnd` at all, and a
  cloud `SessionStart` runs on the cloud VM in the background — there is no
  capture signal to build on, so these hooks are a local-CLI/Desktop feature
  only. Cloud sessions can still use the MCP server's `recall` tool.
- **Restricted Mode.** Devin documents that hooks neither load nor run while
  a workspace is open in Restricted Mode. Nothing fails loudly; there is
  simply no recall and no capture in that workspace.
- **`PostCompaction`.** Not registered: its output contract is unverified,
  and guessing at it risks injecting noise after every compaction.

## Install, upgrade, check, uninstall

```bash
bash install.sh https://your-worker.workers.dev your-token   # install or upgrade
bash install.sh                                              # reuse existing credentials, or prompt
bash install.sh --check                                      # prove the hooks reach the Worker
bash install.sh --uninstall                                  # remove only our entries
```

PowerShell, for Windows:

```powershell
.\install.ps1 -WorkerUrl https://your-worker.workers.dev -Token your-token
.\install.ps1            # reuse existing credentials, or prompt
.\install.ps1 -Check
.\install.ps1 -Uninstall
```

Re-running is safe: the installer replaces only its own hook commands in
Devin's user config and preserves everything else — including entries of
yours that share one matcher object with ours. It backs up the file first
(`<file>.bak-<timestamp>`).

**Devin's config is JSONC, and this installer will not rewrite your
comments.** If the existing file is not strict JSON (comments, trailing
commas), the installer refuses to touch it and tells you to add the entries
manually, rather than silently discarding your comments in a parse/stringify
round trip. A fresh or strict-JSON config is merged normally.

**Restart open Devin sessions after installing** so they load the new hooks.

On Windows, `SECOND_BRAIN_NODE` is registered without quotes when it is a plain
absolute path (the desktop app's `sb-node.exe` launcher in
`%LOCALAPPDATA%\SecondBrain\bin`), because a quoted program path at the start
of a command is a syntax error in PowerShell and a bare one runs the same in Git
Bash, `cmd` and PowerShell. Any other path stays quoted. See
[`claude-code-hooks`](../claude-code-hooks/README.md#second_brain_node-on-windows)
for the reasoning.

### Where the hooks are registered

The installer writes the **user-level** config, so one install covers every
project:

- Windows: `%APPDATA%\devin\config.json`
- macOS/Linux: `$XDG_CONFIG_HOME/devin/config.json`, or `~/.config/devin/config.json`

```json
{
  "hooks": {
    "SessionStart": [
      { "matcher": "", "hooks": [{ "type": "command", "command": "node \"/absolute/path/to/devin-hooks/session-start.js\"", "timeout": 10 }] }
    ],
    "UserPromptSubmit": [
      { "matcher": "", "hooks": [{ "type": "command", "command": "node \"/absolute/path/to/devin-hooks/user-prompt.js\"", "timeout": 2 }] }
    ],
    "SessionEnd": [
      { "matcher": "", "hooks": [{ "type": "command", "command": "node \"/absolute/path/to/devin-hooks/session-end.js\"", "timeout": 45 }] }
    ]
  }
}
```

Non-tool events use an empty matcher, and timeouts are seconds, per Devin's
hook documentation.

Devin also reads a **project-level** `.devin/hooks.v1.json` inside a
repository. The installer never writes it: user-level is the right scope for
a memory integration, and a file dropped into a repository would follow the
repo rather than the user. Create it by hand if you deliberately want
project-scoped hooks instead.

## Where credentials live

`~/.config/second-brain/config.json` (mode 600): the same file every other
Second Brain hook adapter and the CLI already use:

```json
{ "workerUrl": "https://your-worker.workers.dev", "authToken": "…" }
```

Nothing is written into Devin's config and nothing is passed on the hook
command line, so the token never appears there or in `ps`. `SECOND_BRAIN_URL`
and `SECOND_BRAIN_TOKEN` in the environment take precedence when set.

## The MCP server, for model-driven recall

The hooks cover automatic capture and a session-start head start; the MCP
server is what lets the model call `recall`/`remember` deliberately. Connect
it with Devin's own CLI:

```bash
devin mcp add -s user second-brain https://your-worker.workers.dev/mcp
devin mcp login second-brain
```

`devin mcp login` runs the OAuth flow against the Worker's MCP endpoint. The
dedicated `mcp_config.json` file exists since Devin `v3000.3` (Devin Local
3.6); on older versions `mcpServers` lived inside the main config and is
migrated on startup. The desktop installer app in this repository writes the
same `{ "url": … }` entry for you, into the platform paths above.

## What is sent

Recall (`SessionStart`, once per session):

```
GET /recall?query=<project>+decisions+and+context&topK=5&workspace=personal&project=<project>&synthesize=0
GET /brief?lean=1&preview=1&workspace=personal&project=<project>
```

with a project-less second recall attempt if the first returns nothing, all
inside one 3 second cap.

Capture (`SessionEnd`, once per session):

```json
{
  "content": "Devin session in <project>, <date>\n\nUser: …\n\nUser: …\n\nUser: …",
  "source": "devin-session",
  "tags": ["<project>"],
  "workspace": "personal"
}
```

Only the last three user turns are kept in the capture body, never a full
transcript. Before sending, the body is scanned for credentials and each one
is replaced with `[redacted]`: your own configured token wherever it appears,
`Bearer <token>` values, provider key shapes (`sk-`, `ghp_`/`gho_`,
`github_pat_`, `xoxb-`/`xoxp-`, AWS `AKIA…`, Google `AIza…`, Stripe, npm),
JWTs, whole PEM private-key blocks, the password in `scheme://user:password@host`,
any other 32+ character token mixing digits with upper and lower case, and
`TOKEN=`/`SECRET=`/`PASSWORD=`/`API_KEY=`/`*_KEY=`/`CREDENTIALS=` style
assignments, including quoted values with spaces. A UUID, a commit SHA and a
file path are left as they were. The body is capped at 2000 characters.

Set `SECOND_BRAIN_WORKSPACE=company` to write to the shared layer instead. Set
`SECOND_BRAIN_DRY_RUN=1` to print the capture body instead of sending it.

## The gate, and the Worker version

A session is captured only when it contains at least one user turn of 40+
characters and 200+ characters of user text overall: a two-word prompt is
not a session worth keeping.

Capture also requires **Worker 3.0 or newer** (`GET /health` reports the
version, cached for 24 h). Against an older brain, recall still works and the
capture is skipped with one notice per day. One more distinction matters here:
3.0 is when the `/capture` endpoint appeared, but the `devin-session` source
and its transcript treatment on the dashboard arrive with the Worker release
that ships this integration — until your brain is redeployed to it, a capture
is still stored but without the Devin transcript semantics.

## Opt out

```bash
SECOND_BRAIN_HOOK_RECALL=0            # no recall on session start
SECOND_BRAIN_HOOK_CAPTURE=0           # no capture on any adapter (global)
SECOND_BRAIN_HOOK_CAPTURE_DEVIN=0     # no capture from Devin specifically, recall unaffected
```

The per-client switch is checked at `UserPromptSubmit` time too, so opting
out means nothing is even staged locally. Captures already spooled for retry
are held back as well — not deleted, so they resume if you opt back in.

## Failure lines you will see

Hooks report failures on stderr and exit non-zero. Devin's own handling of
hook stderr was not confirmed for every event, so treat stderr as the one
reliable channel, matching every other adapter in this repo.

| Line | Meaning |
|---|---|
| `[Second Brain] recall failed: HTTP 401 unauthorized …` | the token is wrong or was rotated, re-run the installer |
| `[Second Brain] recall failed: HTTP 404 …` | the URL points at something that is not the Worker root |
| `[Second Brain] recall failed: no reply within 3.0s` | the Worker did not answer within the 3 s cap |
| `[Second Brain] session capture failed: HTTP 401 …` | a bad or expired token; re-run the installer |
| `[Second Brain] session capture needs Worker 3.0+ …` | the brain has not been redeployed to v3; shown once a day |
| `Second Brain: daily database limit reached (resets 00:00 UTC). Capture kept on this computer to retry.` | the free plan's daily D1 cap is spent; capture spooled, not lost |
| `Second Brain: could not save this session right now. Capture kept on this computer to retry.` | a network error or a 5xx; also spooled |
| `Second Brain: could not save this session, and could not keep it on this computer to retry. This capture is lost.` | the upload failed and the local spool could not be written safely |

Nothing here blocks the session. A failed hook costs you the recall or the
capture, not the conversation.

A capture that fails with a network error, a 5xx, or a 429 (the daily-cap
response) is kept as one file in `~/.cache/second-brain/capture-spool/devin/`
(a 0700 directory the hook creates and checks is yours and not a symlink;
each file is 0600, written to a temporary name and renamed into place). The
"kept" line prints only after that file exists; otherwise you see the "lost"
line. At most 20 files or 5 MB are kept, oldest dropped first.

The next session start retries them after recall has been printed: at most 2,
inside what is left of its 3 second cap, stopping at the first failure. Each
file is deleted only after its own upload succeeds, so an interrupted retry
never loses or duplicates one. A 400/413/422 drops that file, since a retry
would be refused the same way. A 401/403 is not kept at all; that needs a
fixed token. `install.sh --check` reports how many are waiting.

## Unverified: needs a real Devin smoke test

Checked against https://docs.devin.ai/cli/extensibility/hooks on 2026-10:
the nested `hookSpecificOutput.additionalContext` stdout contract for
`SessionStart`; the nested `hooks.<Event>[{matcher, hooks[]}]` user-config
shape with timeouts in seconds; `session_id` stable per session and
`prompt_id` rotated per user prompt; `source: "startup" | "resume"` on
`SessionStart`; `SessionEnd` local-only with a `reason` field; cloud sessions
not firing `SessionEnd`; hooks not running in Restricted Mode. The contract
tests in `test/integration/devin-hooks-contract.test.ts` pin all of this
against the documented stdin payloads with a loopback Worker.

Still assumed, not exercised in a live Devin session:

- **The exact stdin field casing.** The adapter reads `session_id` /
  `prompt_id` / `source` as documented, and tolerates camelCase mirrors, but
  a real payload has not been captured.
- **`DEVIN_PROJECT_DIR` presence on every event.** The adapter falls back to
  a payload `cwd` and then the process cwd if it is absent.
- **Whether `SessionEnd` fires on window close / kill in Devin Desktop**, or
  only on a clean session exit. Either way a missed end costs one capture
  and the orphaned prompt store is swept after 7 days.
- **Hook stderr surfacing.** Whether a failing hook's stderr is shown to the
  user, logged, or swallowed.

If you run this against a real Devin session, please correct this section
with what you actually observed.

## Smoke test

1. `bash install.sh https://your-worker.workers.dev your-token` (or the
   PowerShell equivalent on Windows).
2. `bash install.sh --check`: confirms the Worker is reachable, prints
   recall/capture status, the last capture time and waiting captures, and
   runs a live `session-start.js` against your brain.
3. Open a project that has at least one memory stored for it and start a new
   Devin session. The first turn should reflect recalled context; if not,
   ask the model to use the MCP `recall` tool.
3a. Confirm recall was scoped to THIS project: check your Worker's logs for
   the `project=` parameter on `/recall`.
4. Have a short back-and-forth (at least one substantial message) and end
   the session cleanly. Confirm exactly one new memory tagged with this
   project's name appears, with source `devin-session`.
5. `bash install.sh --uninstall`, restart Devin, and confirm no Second Brain
   entries remain in the user config while unrelated hooks are untouched.
