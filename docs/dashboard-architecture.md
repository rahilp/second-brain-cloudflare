# Second Brain Dashboard — module layout

Incremental split of the former monolithic `index.html`. Entry point remains `index.html` (Wrangler static assets).

The one-shot migration script that performed this split was removed after use; do not re-run historical split tooling against the modular tree.

## Layers (load order / dependency rules)

| Layer | Path | May depend on |
|-------|------|----------------|
| Pure | `utils.js`, `credits.js` | — (DOM optional via injection) |
| Infra | `js/i18n.js`, `js/state.js`, `js/api.js` | pure |
| UI kit | `js/theme.js`, `js/ui-chat.js`, `js/toast.js`, `js/coach.js`, `js/confirm-sheet.js` | pure, state |
| Feature | `js/clickable-links.js`, `js/recall.js`, `js/recent.js`, `js/remember.js`, `js/undo.js`, `js/history-view.js`, `js/memory-crud.js`, `js/settings.js`, `js/trash.js`, `js/settings-panel.js`, `js/whats-new.js`, `js/update-banner.js`, `js/ai-changes.js`, `js/daily-limit-banner.js`, `js/patterns.js`, `js/stale.js`, `js/loops.js`, `js/pending-due.js`, `js/due.js`, `js/ledger.js`, `js/install-guide.js`, `js/notifications.js`, `js/integrations.js`, `js/team.js`, `js/activity.js`, `js/projects.js`, `js/kanban.js`, `js/graph-canvas.js`, `js/brief.js`, `js/board.js`, `js/chart.js`, `js/home.js` | infra, UI kit, pure |
| Shell | `js/nav.js`, `js/refresh.js`, `js/auth.js`, `js/download-app.js`, `js/app.js` | feature, infra |
| Entry | `index.html` | link/script tags only |

Every script `index.html` loads appears above, and the chain below is the page's
own order. Both are pinned against `public/index.html` by
`test/ui/dashboard-modules.test.ts` — a table that omits a module is how
`home.js`, the file that sets `TEAM_MODE`, went undocumented while `nav.js`
warned about the ordering hazard it creates.

**Never:** pure → feature; feature → `app.js`.

## Script load order

```
i18n.js → utils.js → clickable-links.js → credits.js → state.js → toast.js → coach.js
→ confirm-sheet.js → api.js → theme.js → ui-chat.js
→ recall.js → recent.js → remember.js → undo.js → history-view.js → memory-crud.js
→ settings.js → trash.js → settings-panel.js → whats-new.js → update-banner.js → ai-changes.js → daily-limit-banner.js → patterns.js → stale.js → loops.js → pending-due.js → due.js → ledger.js → install-guide.js → notifications.js → integrations.js → team.js → activity.js → projects.js → kanban.js
→ graph-canvas.js → brief.js → board.js → chart.js → home.js
→ nav.js → refresh.js → auth.js → download-app.js → app.js
```

`home.js` is the file that sets `TEAM_MODE`, and it loads BEFORE `nav.js` — the
ordering `nav.js` depends on when it reveals the team surfaces. It was missing
from this chain, along with six others, which is why the chain is now checked
against the page rather than maintained by hand.

## Module map (original `index.html` sections)

| Section | Module |
|---------|--------|
| Main CSS (head) | `css/main.css` |
| Graph / view CSS | `css/graph.css` |
| Home board tiles and panels | `js/board.js` |
| Board CSS | `css/board.css` |
| "Memories over time" chart math and drawing | `js/chart.js` |
| Global state | `js/state.js` |
| Toasts | `js/toast.js` |
| First-run coach marks (`renderCoachMark`) | `js/coach.js` |
| Destructive-action sheet (`openDangerConfirm`) | `js/confirm-sheet.js` |
| Fetch helpers | `js/api.js` |
| Theme toggle | `js/theme.js` |
| Chat bubbles, markdown | `js/ui-chat.js` |
| Recall tab | `js/recall.js` |
| Recent tab | `js/recent.js` |
| Remember tab | `js/remember.js` |
| Shared `/undo` fetch, result-toast mapping, write-site Undo toasts | `js/undo.js` |
| History timeline CSS | `css/history.css` |
| Memory sheet history list (`renderHistory`): Undo, Restore this version, Show all | `js/history-view.js` |
| Append/edit/forget/view/related | `js/memory-crud.js` |
| Menu stats, digest, vectorize, classify, export | `js/settings.js` |
| Trash sheet (`GET /trash`, Restore, Delete forever), Memories foot and menu Data group entry points | `js/trash.js` |
| Settings panel (trash retention, versions kept; shared with desktop Advanced Settings, contract 4.6) | `js/settings-panel.js` |
| Brain-version what's-new line (dismissible, 14 days from `history_since`) | `js/whats-new.js` |
| "Out of date" banner (Worker version behind `main`; not dismissible below 4.0.4) | `js/update-banner.js` |
| Home board "AI tools changed N memories" line, expand/collapse, Undo/Release, Undo all/Release all (`GET /brief`'s `changes`, `POST /undo`, `POST /undo/group`) | `js/ai-changes.js`, `css/ai-changes.css` |
| Free-plan daily database limit banner (wraps `fetch`; any 429 `daily_limit` response) | `js/daily-limit-banner.js` |
| Due sheet (`GET /due`, snooze/clear/resolve actions, 4-channel deep link) | `js/due.js` |
| Shared IndexedDB pending-due-id helper (`js/due.js` and `sw.js` both load it) | `js/pending-due.js` |
| Decision log sheet (`GET /decisions`, `GET /decisions/calibration`, the calibration dot plot) | `js/ledger.js` |
| Browser-aware "Add to Home Screen" guide sheet, nudge banner, platform detection | `js/install-guide.js` |
| Notifications card (Web Push enable/disable, content-free toggle) | `js/notifications.js` |
| Integrations sheet | `js/integrations.js` |
| Team activity feed (`loadTeamActivity`) | `js/activity.js` |
| Optional clickable http(s) links in memory text | `js/clickable-links.js` |
| Kanban board for `#task` memories | `js/kanban.js`, `css/kanban.css` |
| Graph canvas | `js/graph-canvas.js` |
| Tab nav, tag/time filters | `js/nav.js` |
| Auth connect / showApp | `js/auth.js` |
| Sheet listeners, `init()` | `js/app.js` |
| Escaping, graph layout, vectorize banner | `utils.js` (existing) |
| About credits | `credits.js` |
| Self-hosted fonts (Sora, DM Sans) | `public/fonts/` (`@font-face` in `css/main.css`, no `<link>` tag) |

## The Kanban board (`js/kanban.js`, `css/kanban.css`)

The board shows memories tagged `task`, except two groups it leaves out on
purpose:

- Agent logs: anything also tagged `claude-response`, `codex-response`,
  `devin-response`, `build-log`, or `resume-playbook`. These record what an
  agent did or answered rather than work someone still has to do. It is the
  same list `GET /loops` excludes (`src/memory/loops.ts`).
- Deprecated memories (`status:deprecated`).

Both stay visible in Memories. To put one of those agent logs on the board,
remove its agent-log tag.

Moving a card calls `POST /loops/move` with `{ id, stage }`, where `stage` is
`open`, `in-progress`, `in-review`, `blocked`, or `done`. The Worker reads the
stored row, swaps only its `task:<stage>` tag, and retries if the row changed
in between, so a board loaded earlier cannot overwrite newer content or tags.
Moving to To Do writes `task:open`, because a `status:in-progress` tag already
on the row would otherwise put the card back in its old column.

## The home board (`js/board.js`, `js/chart.js`, `css/board.css`)

The home screen's board is a set of panels rendered from data the Worker
already has, with no client-side invention: a panel that cannot get real data
does not render, rather than showing a placeholder or a zero.

`renderBoard(brief)` is the entry point, called once on load and again on
refresh. It clears `#board-tiles` and `#board`, builds the four tiles (memory
count from `brief.total`, connections from `GET /stats/graph`, recalls and
contradictions from `GET /stats/recalled?limit=5`), then calls every function
in `BOARD_PANELS` in order and appends whatever each one returns.

`BOARD_PANELS` is a plain array of panel-render functions, and registration
order is display order:

```
renderGrowthPanel, renderDecisionPanel, renderGraphPanel, renderRecalledPanel,
renderNightPanel, renderUpkeepPanel, renderSourcesStatusPanel,
renderCapsulePanel, renderResurfacePanel, renderLinksPanel, renderTopicsPanel
```

Each panel reads one endpoint (a few share one; see below), decides for
itself whether it has enough to show, and returns nothing when it does not.
`renderBoard` awaits each in turn inside a `try/catch`, so one panel throwing
never takes down the rest of the board.

**`boardFetch(path)` is the hide-on-missing contract every panel is built
on.** It fetches `path` against `WORKER_URL` with the caller's bearer token
and returns `null`, never throwing and never returning a partial or
fabricated shape, on any of: a network error, a non-ok HTTP status, or a body
with `ok: false`. Every panel renderer checks its own required fields on the
result and returns early (rendering nothing) when they are missing. This is
the same pattern `brief.js` already used for `/brief` against an older
Worker, generalized to every board panel: a 403 or 404 from an endpoint an
older Worker does not have yet, or a field a newer Worker has not started
returning yet, makes that one panel not exist rather than rendering broken or
half-empty.

**`boardFetchOnce(key, path)`** memoizes the first fetch of a render pass in
a `Map` that `renderBoard` clears at the top of every call, so two readers of
the same endpoint in one render share a single request instead of hitting the
Worker twice. `GET /stats/graph` backs the connections tile, the "how it
connects" graph preview, and the "kinds of links" panel; `GET
/stats/recalled?limit=5` backs the recalls tile, the contradictions tile, and
the "what you keep coming back to" panel. Both go through `boardFetchOnce`
keyed `'graph'` and `'recalled'` respectively; every other panel's endpoint is
read once per render and goes through plain `boardFetch`.

**Endpoints each panel reads:**

| Panel | Endpoint |
|-------|----------|
| Growth chart ("Memories over time") | `GET /stats/activity?days=N`, falls back to `brief.activity` |
| Needs a decision | `brief` (insights + stale claims, no separate fetch) |
| How it connects (graph preview) | `GET /graph?limit=120`, tile count from `GET /stats/graph` |
| What you keep coming back to (most recalled) | `GET /stats/recalled?limit=5` |
| Last night | `GET /stats/night` |
| Upkeep | `GET /stats` |
| Sources | `GET /integrations` |
| Prompt capsule | `GET /prompt-capsules/core` |
| Worth re-reading | `brief` (resurface field, no separate fetch) |
| Kinds of links | `GET /stats/graph` |
| Topics | `brief` (topics field, no separate fetch) |
| Rail note (version, index health, connected host) | `GET /health` |

**Fallback behavior against an older Worker.** The growth chart is the one
panel with a real degraded mode rather than a binary show/hide: it always
fetches `/stats/activity?days=90` first, and if that comes back live (an
array of per-source series) it renders the full chart with a 30/90/365 range
control and a table toggle. If it does not, the panel still renders from the
14-day single-series strip `brief.activity` already carries, but the range
control and table toggle are removed outright rather than shown disabled,
with a muted note (`board.chartNeedsUpdate`) explaining that sources and
longer ranges need the Worker update this dashboard ships with. Every other
panel is a hard hide: no data, no partial render. The contradictions tile is
the clearest example: it only appears when `total_contradictions` is a
number in the `/stats/recalled` response, so an older Worker's brain shows
three tiles, not a fourth tile reading zero. The last night panel makes the
same distinction one level deeper: a `null` `ranAt` means a real response
from a Worker that has the endpoint but has not completed a nightly run yet,
and is treated the same as a missing endpoint (the panel hides), while a
non-`null` `ranAt` with `insightsProposed: 0` still renders (that row alone
hides at zero, since the weekly insight pass does not run every night).

## The destructive-action sheet (`js/confirm-sheet.js`)

One `#confirm-dialog` element, parameterised. Every irreversible action in the
dashboard goes through it; there is deliberately no second sheet, because two
would diverge the first time either was restyled.

```js
openDangerConfirm({
  title, body, confirmLabel,          // already translated
  checkboxLabel,                      // optional modifier; '' or omitted hides the row
  onConfirm: async (checked, done, progress) => { /* … */ done() },
  onClose: () => { /* reset the caller's own state */ },
})
```

Four rules. Rules 1 and 2 are about the sheet; rules 3 and 4 are the ones that
have actually bitten, and both are about the order you touch your own state in.

**1. The sheet does not close on accept.** The action decides when it is done,
which is what lets it show progress copy on the accept button (`confirmForget`
writes `t('memories.forgetting')` there). Close it yourself, with `done()`.

So every path through your action has to reach `done()`. If none does, nothing
closes the sheet: it stays on screen with its accept button still disabled,
because the sheet releases the double-submit guard when your action resolves
but only re-enables the button when your action *throws*. The user can then
neither accept nor retry — only Cancel or the backdrop gets them out. Leaving
the sheet open on a failure path is a legitimate choice, and `confirmForget`
makes it deliberately so the user can retry after a failed forget;
`disconnectIntegration` takes the other option and closes on both paths,
reporting the failure in a toast. What is never right is falling off the end of
an action without having done either.

**2. Close with the `done()` you were handed — never with `closeConfirm()`.**
`done` is the second argument to `onConfirm`. It is bound by lexical scope to
the question your action is answering, and it does nothing once that question
has been dismissed and replaced. That matters because your POST can resolve
long after the user moved on: without it, a slow disconnect closes — and fires
the `onClose` of — whatever sheet is on screen by then.

The same applies to the words on the accept button, which is why `onConfirm`
gets a third argument. `progress(text)` writes `#confirm-accept-btn` and is
scoped by the same lexical generation, so it goes quiet once your question has
been superseded. **Anything you write to the sheet AFTER an `await` has to go
through it**; a write before your first `await` is on your own question by
definition, which is why `confirmForget`'s single "Forgetting…" is safe written
directly. The bulk layer move is the caller that proves the rule: it writes
"Moving 3 of 3…" from inside a loop, and writing the element directly meant a
batch the user had dismissed went on labelling the *forget* question that
replaced it — "Forget this memory?" under a button reading "Moving 3 of 3…".

`closeConfirm()` takes no argument and closes whatever is currently open. The
rule is about where it is called FROM, not about how many places call it: it is
for ambient dismissals — a caller that genuinely means "close what is on
screen" — and it must never be called from inside an action. It is not scoped,
and nothing in the sheet can make it so: an action can be suspended at an
`await` while another action runs, so there is no "currently running action"
for a module-level variable to hold.

In tree the sheet has thirteen callers — memory forget, Delete forever and link
removal (`memory-crud.js`), Restore this version on a history row
(`history-view.js`, `tone: 'primary'`), integration disconnect and the move of
an integration's already-synced memories into its current layer
(`integrations.js`), token rotation, suspension and removal (`team.js`), the
memories list's bulk layer move (`recent.js`), project deletion
(`projects.js`), a mirror-locked restore confirm (`trash.js`), and the home
board's "AI tools changed N memories" line's Undo all/Release all
(`ai-changes.js`, `tone: 'primary'` for Release all) — and every
one of them closes with its `done()`. The
bulk move is the one whose action is long enough for the double-submit guard to
matter in practice: it posts one `/share` per selected row, sequentially, and
closes with the `done()` it was handed after the last of them, never with
`closeConfirm()`. `closeConfirm` itself has four callers, all ambient. Three
are the user dismissing what they can see: the Cancel button in `index.html`,
the backdrop listener in `app.js`, and the Escape handler in
`confirm-sheet.js`. The fourth is `confirmForget`'s `done || closeConfirm`
fallback (`memory-crud.js`), which only takes effect when something invokes
`confirmForget()` directly rather than through the sheet — a test, or Phase 1
code — so it is not an action-internal call either.

The three `team.js` callers were written against an earlier draft of this API
that passed a generation token, and closed ambiently for a release; the bug
that produced was a rotation resolving after its sheet had been replaced,
closing the forget question that replaced it and nulling `pendingForgetId`.
`test/ui/sheet-caller-isolation.test.ts` loads `team.js` and `memory-crud.js`
over one sheet specifically to keep that from coming back: a per-module suite
asserting its own outcomes cannot see damage done to another module's question.

**3. Snapshot your state BEFORE you close.** Closing fires your `onClose`, and
`onClose` is where your state reset lives, so anything you read *after* your own
`done()` reads `null`. `confirmForget` copies `pendingForgetId` and
`pendingForgetCard` into locals as its first act, and depends on that.

**4. Set your pending state AFTER calling `openDangerConfirm`, not before.**
Opening dismisses the sheet it replaces, and that dismissal runs the outgoing
caller's `onClose`. If the sheet being replaced was one of your own, its
`onClose` clears exactly the state you just set. `openConfirm` opens first and
assigns afterwards for this reason.

Two hazards the sheet handles for you, both created by replacing a modal
`confirm()`: a second `runConfirmAction()` while your action is in flight is
dropped and the accept button is held down for the duration (no double POST),
and the button is released again if your action throws. Your action's errors
propagate — the sheet does not swallow them.

**The double-submit guard is per QUESTION, not per caller**, and dismissing a
sheet does not cancel the action it started. So an action long enough to be
dismissed mid-flight owns two things the sheet cannot: stopping itself, and
refusing to start twice. The bulk layer move does both — an `onClose` that sets
a `cancelled` flag its loop checks at the top of every turn, and a
`bulkMoveInFlight` flag it returns early on (and renders its two buttons
disabled from, so it is a held control rather than a dead one). Without them,
Escape mid-batch and a re-confirm ran two loops over the same ids: six POSTs
for three rows, and with opposite targets, two `/share` calls racing over one
row with its final layer decided by whichever response landed last.

`openDangerConfirm` returns the question's generation number. It is there for
tests and logging; it is not how you close, and nothing is load-bearing on it.

**Keyboard and screen reader.** The sheet replaced `confirm()`, which was
Escape-dismissable and announced as a dialog for free, so it restores both
rather than losing them in the swap. `#confirm-dialog` carries `role="dialog"`,
`aria-modal="true"`, `aria-labelledby="confirm-title"`,
`aria-describedby="confirm-body"` and `tabindex="-1"`; opening moves focus onto
it and closing returns focus to whatever invoked it; Escape closes through
`closeConfirm` (the ambient path, same as Cancel) and Tab cycles inside the
sheet. Callers get all of this by using the sheet — there is nothing to opt
into. Covered by `test/ui/confirm-sheet-a11y.test.ts`.

## Tests

Vitest covers `utils.js` (`test/ui/utils.test.ts`, `test/ui/graph-clusters.test.ts`) and dashboard module load order / inline-handler contract (`test/ui/dashboard-modules.test.ts`). Feature modules use classic globals; test pure helpers via `utils.js` dual CJS export.

## Deploy

No build step. Wrangler serves `public/` as static assets; `installer/scripts/bundle-worker.mjs` copies the tree recursively into `worker-dist/assets/`.

## Split status

Completed: all CSS and JS extracted from the monolithic inline blocks. `index.html` is markup + external link/script tags only. Duplicate unused `filterRecent` was dropped during the split (dead code; filtering uses `onTagChange` / `applyRecentFilters`).
