# Changelog

All notable changes to Second Brain are documented here. Version numbers match `SB_VERSION` in `src/env.ts` and the desktop app release.

## [Unreleased]

**New**

- The Pi coding agent now has a native extension that recalls project memories before the first model call of a session, re-injects them after compaction, and captures the conversation automatically when a session goes quiet, compacts, or ends. Its captures are labelled `pi session` in the dashboard. Install it with `integrations/pi-extension/install.sh <worker-url> <token>` (or `install.ps1` on Windows).

**Fixes**

- Searching with a month and day but no year, such as "on August 17" or "around August 17", now looks at the most recent one. Before, it always meant the current year, so after New Year most of these searches looked at a date still to come and found nothing (#510).

## [4.2.8] - 2026-12-31

**New**

- The desktop app can finish a first setup that failed partway. Before, if setup stopped after creating storage, or you deleted the `second-brain` Worker to start over, the app refused to continue because the storage names were taken. Create and Find now offer to finish setup with what was left behind. The app asks before it reuses storage it has no record of creating, and it deletes nothing in Cloudflare. It refuses storage that holds saved memories or other data, belongs to a team, or is used by another Worker (#500, #502).

**Fixes**

- Forgetting a memory or marking it Wrong now also removes automatic digests and pending insights built on it from recall, the brief, and the other places they showed up. The digest's other memories return to normal and can join a new digest, which leaves out the one you removed. Digests you edited or marked Trusted stay visible with a warning. Digests that were already flagged before this update are cleaned up by the nightly job, up to 8 a night (#496).
- A memory marked Wrong is no longer included in new digests (#494).
- Notion and calendar sync no longer bring back a memory you deleted when its page or event is edited later. If you restore the memory from the trash, it keeps syncing. A page or event that is removed at the source and later comes back is still saved again (#495).
- A date that doesn't exist is now also refused when it includes a time zone, such as `2026-02-30T09:00Z`, both for reminders and for the dates a memory was true from and until. Reminders with a time zone must now use an ISO date and time, so `Jun 15 2026 09:00:00 GMT-0500`, which used to work, returns an error. Thanks to @Haasini-kudala (#492).
- The Codex CLI hooks installer follows `CODEX_HOME`. Before, it always wrote to `~/.codex/hooks.json`, which Codex doesn't read when `CODEX_HOME` points somewhere else. If you installed the hooks that way before, the old entry in `~/.codex/hooks.json` stays there and can be deleted by hand (#499).
- The instruction files for Claude, ChatGPT, Codex CLI, Cursor, Devin and OpenCode no longer describe teams with old version 3.0.0 wording, and all give the same current guidance. To pick them up, run `./scripts/connect-ai-clients.sh` again for Claude Code and Codex CLI, or paste the new file into the other tools (#501, #506).
- The tips that `connect-ai-clients` prints when it finishes no longer mention version 3.0.0. They say to run the script again after an upgrade (#507).
- The dates a memory was true from and until, and the date for an as-of search, now accept the same date and time formats as reminders. Before, `2026-06-15 09:00:00+02:00`, with a space instead of a `T`, or a time with more than three decimal places worked for a reminder but was refused for the others (#505).

## [4.2.7] - 2026-12-27

**New**

- The dashboard is available in Spanish. It is picked automatically when the browser is in Spanish, and Settings has it next to English and Italian. The desktop app itself is still in English and Italian. Thanks to @robertovg (#486).

**Fixes**

- A reminder set for a date or time that doesn't exist, such as `2026-02-30` or `25:00`, is now refused with an error. Before, it moved to a later day without telling you. A date that includes its own time zone is not checked this way yet. Thanks to @luxiaoyu070 (#483).
- Some long memories no longer get an extra search entry that only repeats the end of the previous one. It used an additional embedding each time and could show up in recall by itself. Memories already saved keep theirs until they are next edited. Thanks to @wtfashwin (#487).
- Rolling memories up into a digest reads far fewer database rows. It used to check every memory in the workspace, so on a brain with a few thousand memories a day of rollups could use up the daily row reads on Cloudflare's free plan. Thanks to @Nightwing-Rb for the report (#484).

## [4.2.6] - 2026-12-25

**Security**

- A brain no longer opens with the example password published in this repository. Cloudflare's Deploy button could fill it in, so a brain set up that way may have been open to anyone. If yours is affected, signing in now tells you to set your own `AUTH_TOKEN` in the Cloudflare dashboard. Your memories are kept. Then disconnect every AI tool with `POST /oauth/revoke-all`, because anyone who signed one in with the example password would still be connected.
- Changing your password now turns the old one off. Before, the dashboard and API kept accepting the old password and refused the new one, and the old one could still sign in new AI tools. AI tools that are already signed in stay connected, as before; to disconnect them, use `POST /oauth/revoke-all`.

**New**

- The dashboard has a Kanban tab for `#task` memories. Columns follow To Do, In Progress, In Review, Blocked, and Done. Cards can be dragged on a desktop or moved with the control on each card on a phone. Project, tag, and text filters sit above the board. Moving a card changes only its workflow tag, so it cannot overwrite text or tags edited elsewhere since the board loaded. Cards show when a task is held out of search or shared with the team. As in the open loops queue, tasks tagged as agent logs (`claude-response`, `codex-response`, `devin-response`, `build-log`, or `resume-playbook`) are left off the board.
- Memories has a Task visibility control. It includes all tasks by default, so the current view does not change. It can also exclude done tasks or exclude every task, and the same choice applies to both the list and the graph. Choosing `task:done` or `task` in the tag filter switches the control so those rows still appear.
- Settings has a Kanban board switch, on by default. Turning it off hides the Kanban tab, skips Kanban fetches, and returns Memories to the unfiltered list and graph.

**Other**

- The Team page no longer issues a token for the brain's owner, who signs in with the brain's password. If you replaced the owner's token there before, sign in with the password instead.

## [4.2.5] - 2026-12-24

**Security**

- Text in a memory or tag can no longer run as script when you click a button on it in the dashboard.
- Resetting a team member's token now also disconnects the AI tools they connected by signing in. Before, those stayed connected until every connection on the brain was revoked.
- Repeated failed sign-ins from one address are paused for a minute, and a brain accepts at most 100 new AI tool registrations a day. Before, anyone could use up a free plan's daily storage writes by registering tools, which stopped connected tools from refreshing their sign-in. Tools already connected are not affected by either limit.

**New**

- Settings has a Clickable links switch, off by default. Turning it on makes `http` and `https` addresses in memory cards and the detail sheet open in a new tab. Other schemes stay plain text.

## [4.2.4] - 2026-12-22

**Fixes**

- Undo after saving from the dashboard's Home no longer trashes an existing memory. When the new note had been merged into a memory or had replaced one, Undo sent that memory to the trash. It now restores the earlier version. Undo on a brand-new note also reports what actually happened: moved to the trash, deleted for good because it was too large, or refused. Thanks to @retinapeg (#461).
- Home keeps what you typed when a save fails, for example at the daily limit or on a server error. Before, only a lost connection or an oversized note kept the text. Thanks to @retinapeg (#460).
- Saving from Home no longer cuts `#setup` out of a link such as `guide#setup`, or part of a word such as `#café`. Home now sends the text as typed and the Worker finds the hashtags, by the same rules as `remember`. Thanks to @retinapeg (#462).
- A long session capture from the Codex CLI, Cursor, Devin or OpenCode integration keeps your latest messages. Before, one long earlier message could use up the 2,000 characters and push out the final decision. Thanks to @retinapeg (#463).

**Other**

- An `installer-vX.Y.Z` release also publishes that version to the MCP Registry (`io.github.rahilp/second-brain`). The registry publish does not block the desktop installer.

## [4.2.3] - 2026-12-14

**Security**

- A session capture that failed to upload and was kept on the computer to retry is now sent only to the brain it was meant for. Before, it went to whichever brain was set up when the retry ran, so after switching brains it could land in the new one. Each kept capture now records its brain's address, and a retry skips any capture kept for a different brain. A capture kept by an earlier release has no recorded address, so it stays on the computer, unsent, until the 20-capture or 5 MB limit removes it.

## [4.2.2] - 2026-12-14

**New**

- A "Star on GitHub" link on the desktop app's ready screen and in the memory dashboard's sidebar, for people who want to support the project.

## [4.2.1] - 2026-12-13

**Fixes**

- An AI client that opens the MCP connection's live event stream (`GET /mcp`) no longer hangs. The Worker read every response to completion before passing it on, and that stream stays open, so the request never returned. Only `POST` responses are read now. Thanks to @nerimoe.
- Replacing a memory with `update` keeps its line breaks, the indentation of lines after the first, and Markdown hard breaks, where it used to flatten lists, paragraphs and code blocks onto one line. Runs of blank lines are reduced to one. `remember` still joins text onto one line. Thanks to @gonghailink.
- Hashtags follow clearer rules in both `remember` and `update`. Thanks to @lethaldosestudios.
  - A hyphenated hashtag is one tag: `#motion-idea` is tagged `motion-idea`, not `motion` with `-idea` left in the text. Recall still gives memories tagged `motion` before this release the same boost for a `#motion-idea` query.
  - A `#` glued to a word or inside a link or URL (`foo#bar`, `guide#getting-started`, `[intro](#setup)`, `a;#b`) is left in the text, and so is a hashtag that runs straight into other letters (`#café`, `#status:canonical`).
  - In `update`, nothing inside a fenced code block becomes a tag, including fences inside lists and quotes, so `#include` or a CSS `#main-nav` stay in the code. `remember` skips fenced code too, but still joins it onto one line.
  - A hashtag that names one of Second Brain's own markers (such as `#owed-to-me` or `#conflict-held`) stays in the text instead of becoming a tag.
  - Hashtags beyond the 64-tag or 128-character limits stay in the text instead of becoming tags, including when another edit adds tags at the same moment.
  - This release does not re-tag existing memories.
- Every tool has a Title Case display name ("List Recent", "Set Status", …) for apps that show one, such as ChatGPT. Tool names and behaviour are unchanged. Thanks to @yusoofsh.

**Other**

- The desktop app moves to current versions of its random-number, hashing and folder-lookup libraries (`rand` 0.10, `sha1`/`sha2` 0.11, `base64` 0.23, `dirs` 7). The password breach check, the Cloudflare sign-in challenge and Worker upload hashes produce the same values as before (tests pin each against known vectors), and generated passwords keep their format, now drawn with exactly uniform sampling. Building the app from source now needs Rust 1.94 or newer.
- The macOS `.dmg` on the release page is now the notarized copy with its ticket stapled, so it opens cleanly even offline. Earlier releases uploaded it before stapling.

## [4.2.0] - 2026-12-13

**New**

- Devin CLI and Devin Desktop support: session hooks recall project context when a local session starts and save the conversation when it ends, installed with a non-destructive merge into Devin's user config that preserves existing hooks. The desktop app can also connect Devin's MCP configuration alongside Claude Code and Cursor. Cloud sessions are not captured (Devin does not fire `SessionEnd` there); they can still use the MCP `recall` tool. See [`integrations/devin-hooks/`](integrations/devin-hooks/). Thanks to @FaberVi (#439).
- The desktop app sets up automatic session saving on a computer without Node.js. The first Connect with "Save my sessions automatically" on downloads the official Node.js 26.13.1 (LTS) build into the app's own folder, checks it against a SHA-256 built into the app, and points the hooks at it. No admin rights or system changes, and a Node.js 18 or newer already on the computer is used instead. The hook installers accept `SECOND_BRAIN_NODE=/absolute/path/to/node` to do the same by hand.
- The desktop app's "Set up CLI" row installs the `brain` command itself and no longer tells anyone to install Node.js or type a command. It uses the Node.js already on the computer when there is one, and otherwise the same app-owned copy automatic session saving uses (checked against its SHA-256, refused up front where it cannot run). The command goes into the app's own folder with no admin rights, install scripts off, and its own npm settings and cache, so nothing of the person's is read or changed. It also gets a `brain` launcher in `~/.local/bin` (or `~/bin`) when that folder already exists and is already on the shell's PATH, and no shell file is edited. Each outcome has its own plain-language message in English and Italian: installed, offline (try again), needs a newer macOS or Linux, can't run here, and failed (try again). The auth token is never passed to the installer.
- Memory Explorer: a read-only panel for browsing and searching your memories inside the chat, in apps that support MCP Apps (Claude on the web and desktop, ChatGPT). It opens through a new tool, Explore Memory (`explore_memory`), which the AI calls only when you ask to see, browse or explore your memories ("show me my memories", "open my second brain"), never on its own to look something up, so the panel doesn't pop up mid-conversation. `list_recent` stays plain text, and apps without MCP Apps get your recent memories as text from Explore Memory.
- The panel is a compact list: search, an All / Mine / Team switch, a project filter, and Recent / Projects views. Each memory is two lines (its text, then the date, the app that saved it, the author when shared, the project and up to three tags). Choosing one opens it in place, where "Ask about this" posts it to the chat as your message and "Add to my next message" attaches it quietly; each button appears only when the app supports it. The panel sizes its frame to its content, offers Expand where the app has a full-screen view, works on phones and with screen readers, and is checked for contrast in light and dark.
- The panel changes nothing and can call only `list_recent`, `recall`, `get` and `list_projects`. A memory held out of recall shows only a one-line notice, never its text, and can't be opened, asked about or added to the chat.
- Ported from the Memory Explorer in [yusoofsh/secbrain](https://github.com/yusoofsh/secbrain) by @yusoofsh. Thank you. Both projects are MIT licensed.

**Fixes**

- Windows: the OpenCode installer (`install.ps1`) no longer fails to load in PowerShell, and the hook installers, including Devin's, accept a config file saved with a byte-order mark (Notepad and PowerShell 5.1 write one).
- Windows: session hooks that use the desktop app's own Node.js run in every shell an AI tool may start them in (Git Bash, `cmd`, Windows PowerShell and PowerShell 7). The app keeps `sb-node.exe`, a hard link to its Node.js, in `%LOCALAPPDATA%\SecondBrain\bin`, and the Claude Code, Cursor, Codex CLI and Devin installers register it without quotes, which PowerShell would otherwise reject. Hook input and exit codes pass through unchanged. A Node.js you installed yourself under `C:\Program Files` is registered as plain `node`, and re-running Connect replaces older hook entries.

## [4.1.1] - 2026-12-12

**Security**

- Dependency updates clear every advisory `npm audit` reports, from 23 findings to 0, including a critical one in `cross-spawn` and high-severity ones in `undici`, `ws`, `sharp` and `zod`. The zod advisory let oversized input exhaust the Worker's memory. The Worker's AI tool connection libraries move to `agents` 0.36 and MCP SDK 2.4.

**Fixes**

- The tool list AI clients read is unchanged by the zod update. The new zod writes the `update` tool's `valid_from` and `valid_until` fields in a form some strict clients reject, and a client that rejects one tool can drop the whole list. The Worker now writes them in the form clients already accept.

**Other**

- Every pull request now runs the real Worker bundle in Cloudflare's runtime and uses it like an AI client: the tool list, a full session of tool calls, OAuth sign-in, the REST endpoints and every cron. It needs no Cloudflare account. Run it locally with `npm run smoke`.

## [4.1.0] - 2026-12-11

**New**

- OpenCode support: a native V2 plugin recalls project context before a session's first model call, re-injects it after compaction, and saves the conversation after a quiet period or when the session ends. It installs into OpenCode's automatic plugin directory and leaves `opencode.json(c)` untouched. See [`integrations/opencode-plugin/`](integrations/opencode-plugin/).

**Fixes**

- The desktop app's CLI setup installed the wrong npm package. It ran `npm install -g second-brain-cli`, which is an unrelated package from another author, instead of ours, `second-brain-cf-cli`. The `brain` command never appeared, and the app still reported the CLI as installed. It now installs `second-brain-cf-cli`, and reports success only once `brain` is available. If you used CLI setup in an earlier version, remove the other package with `npm uninstall -g second-brain-cli`, then install ours with `npm i -g second-brain-cf-cli`.
- OpenCode: if OpenCode doesn't answer a session lookup, the plugin no longer saves that conversation under the wrong project or saves a subagent's conversation. It tries the lookup once more, and skips the save if there's still no answer. The conversation is saved on the next attempt.

**Other**

- Windows builds are now signed with the SignPath Foundation release certificate.
- The desktop app's About section now credits Alan Shan (@AlanVane), @vchaindz, @wtfashwin and @therealfreddied, and links Vincenzo Fabiano's GitHub profile (@FaberVi).

## [4.0.7] - 2026-11-30

**Fixes**

- The version an AI tool sees when it connects now matches the Worker and the desktop app. It had stayed at 4.0.0 since that release, because later releases updated the Worker and the app and left the connection version behind. Connecting now reports the same version as the Worker.

## [4.0.6] - 2026-11-29

**Performance**

- AI tool requests spend less time and memory preparing the tool server. The checks for each tool's inputs are built once and reused. Each request still has its own server and its own view of your memories. Tool names, descriptions, input rules, and results are unchanged.

## [4.0.5] - 2026-11-29

**Fixes**

- A stored night summary is no longer returned when a count field is present but is not a nonnegative integer. `readNightSummary` still never throws and still does one KV read. JSON that cannot be parsed, and a `ranAt` that is not a finite timestamp, still return null. Count fields that are absent still default to 0, so older records keep loading. Write and read failures stay non-fatal. Their logs are a static line and no longer include the workspace id, the KV key, or the exception.

## [4.0.4] - 2026-11-29

**Update now if you host your own brain.** Redeploy before December 5, 2026. From a clone: `git pull && npm run deploy`. With Deploy to Cloudflare: pull the latest changes into the GitHub repo Cloudflare made for you, and Cloudflare redeploys it. With the desktop app: update the app, then accept its offer to update your Second Brain. Brains on 4.0.3 or older lose their AI tool connections on a schedule, and this release is the fix.

**Fixes**

- AI tool connections no longer expire. Since 3.0.0, Claude, ChatGPT, Cursor and other tools connect through OAuth, and the OAuth library forgot each tool's registration after 90 days. The first connections made in early September would have stopped working around December 5 with no warning, and every later one 90 days after it was made. Registrations are now kept until you disconnect them.
- Each connection's sign-in also no longer runs out 30 days after it was made. Refreshing did not extend it, so tools that kept running were asked to sign in again once a month, or failed. Access tokens still last an hour and are renewed automatically. Disconnecting every AI tool at once works as before, from the desktop app or with `POST /oauth/revoke-all`.
- Connections made before this release are kept too. The first request after you redeploy rewrites the brain's existing tool registrations and sign-ins without their expiry, once, and logs how many it updated. A connection that had already lapsed before you updated is not brought back: reconnect that tool.
- The dashboard now says when your brain is on an older version than the latest release, with a link to what changed. A brain on a version that loses its AI tool connections gets a warning it can't dismiss.

## [4.0.3] - 2026-11-10

**Fixes**

- Search by meaning and duplicate detection work again on brains whose Vectorize index has no `workspace_id` metadata index, which includes every brain the desktop app set up. Vectorize matches nothing on a filter it has no index for, so these brains were quietly finding only keyword matches. The brain now notices, searches the whole index instead, and `/health` reports `"workspaceFilter": { "supported": false }`. Results are still limited to memories you can read (#396).
- The desktop app creates the `workspace_id` metadata index when it sets up a new brain or a new index for an embedding change. An existing brain keeps working without it. Adding the index and re-embedding is optional and only helps a team brain rank its own memories; the README has the steps (#396).
- On a team brain, saving a memory very close to a colleague's private memory could be refused as a duplicate, and the reply named that memory's id. Duplicate checks now compare only against memories in the workspace you are saving to. A deleted memory can no longer block a new one either (#396).
- The dashboard's "Vectorize index not found" banner lists both setup commands and no longer covers the top of the page when "How to fix" is open (#396).
- Thanks to @vchaindz for tracking down the missing index (#394).

## [4.0.2] - 2026-11-09

**Fixes**

- Naming a team you don't belong to is now refused with a clear error, for reads and writes alike. Before, a write that named another team could land in a different workspace, and a read that named one could return that team's memories. The dashboard and API answer with a 400 and the reason, and AI tools get the same message. Thanks to @wtfashwin for the write-side fix (#389, #391, #392).
- AI tools that ask before running every tool can now run the ten read tools without asking: `recall`, `get`, `list_recent`, `connections`, `brief`, `digest`, `history`, `list_projects`, `list_teams` and `get_prompt_capsule`. Tools that change your memories still ask first. Thanks to @vchaindz (#393).
- `npm run vectors:create` now also creates the `workspace_id` metadata index that recall's workspace filter depends on. Without it, meaning-based recall can come back empty and only keyword matches are found. A brain set up by hand before this release can add the index with `npm run vectors:metadata-index` and then re-embed; the README has the steps. The desktop app and Deploy to Cloudflare setups get the same fix in a later release. Thanks to @vchaindz (#394).

## [4.0.1] - 2026-10-13

**Fixes**

- Cold starts on Cloudflare are fast again. In 4.0.0, the check a brain runs at startup to see whether its database needs updating used a query Cloudflare's database rejects. The check failed every time, so each cold start re-ran the full database setup before answering, and the first request after a quiet spell could be slow or time out. The check now stays within Cloudflare's query limits, and a test fails if it ever goes over them again. Thanks to @therealfreddied (#386).

## [4.0.0] — 2026-09-30

**Session hooks**

- Session start no longer spends Workers AI allowance: hooks inject your ranked memories directly.
- Session capture keeps only what you typed and the assistant's replies: instruction files, environment details and tool context are left out, and likely secrets are masked.
- Cursor recall comes from session start; use the MCP recall tool for guaranteed recall.

**Activity history**

- A failed edit no longer shows up in a memory's history as an update. When the search re-index failed and the memory was left unchanged, the dashboard's edit still recorded an "updated" event; now only a saved edit does.
- A memory replaced by a newer, contradicting one now records that in its history (status changed to deprecated, with the reason and the newer memory's id).
- Memories removed by an integration are now recorded in the audit trail: a trashed Notion page, a cancelled or pruned calendar event, or "delete synced memories" on disconnect. Each record names the reason and the integration. The dashboard does not show these records yet, and the trail is best effort: if a batch of records fails to write, it is logged and skipped, and the deletion still goes through. The audit records for a large deletion are written in batches of 50.
- Every memory audit record now says where the change came from: `mcp` for an AI assistant, `rest` for the dashboard and API, or `system:<job>` for a background job.
- A memory's version history now records which AI tool made the change on every kind of change: edits, status changes, actions, validity changes and undo. Before, only some of these recorded it.

**Saving**

- Nine tag prefixes are reserved for the brain's own use: `quarantine:`, `edited-canonical:`, `standing:`, `ledger:`, `confidence:`, `confidence-source:`, `outcome:`, `review-rearms:`, `counterparty:`, plus the bare `owed-to-me` marker. A tag in one of these that a person or an AI tool tries to set directly on `remember` or `update` is not saved, and the reply says so. A tag you already had that merely looks like one of these (an `outcome:won` or `confidence:high` from before this change) keeps showing normally; nothing stored is rewritten. In the rare case where an older tag happens to exactly match the value format the brain itself writes (an `outcome:right` from before this change, say), it is treated the same as one the brain wrote itself: shown as a system tag, and left off a replacement unless you name it again. The features that use these prefixes (standing instructions, decisions, commitments and self-protecting quarantine) are described below.
- The nightly digest and the weekly insight pass never merge into or replace a memory you or an assistant wrote. If one of them writes something that looks like an existing memory, it saves a new memory flagged as a possible duplicate and leaves yours untouched (a digest merges only into an earlier digest, and an insight only into an earlier insight, and never into one you have edited). If what they write contradicts one of your memories, they save it as a draft and leave your memory as it was, instead of marking yours deprecated. A digest that contradicts one of your memories is saved as a held draft instead, and that topic is not digested again while the draft stays as it is. Edit it, confirm it, delete it or mark it deprecated and the next nightly run digests the topic normally.
- A single memory is now capped at about 20,000 words (128 KB). Saving, appending or updating past that cap saves nothing and tells you to split it into smaller memories.
- A memory too long for the automatic hidden-instruction check (well past the 128 KB cap's own text) is held rather than scanned. It never reaches an AI prompt; read it in the dashboard and release it, or save it shorter next time.

**Trash and undo**

- Forgetting a memory now moves it to the trash instead of deleting it right away. It stays there for 14 days by default (7, 14, 30 or 90 in Advanced Settings), and drops out of recall and search immediately. Restore it from the trash, or say "undo that" to bring it straight back.
- Every change to a memory is kept: up to 20 versions by default (10, 20 or 50 in Advanced Settings). Say "undo that" to reverse your most recent change, ask for an older version by date, or use the dashboard's history view. Undoing a burst of related changes (a big cleanup, several contradictions in a row) can be reversed in one step, both from chat and from the dashboard's "Changed by AI tools" panel.
- A memory that was permanently deleted before this release, or a version written before the brain was updated, cannot be brought back. Everything since update day can.

**Time and validity**

- Say when something became true or stopped being true, and recall keeps both the current fact and its history straight: "I moved to Austin in June" records the date; "I lived in Boston until 2020" records that it ended. When you ask your AI about a memory, it can tell you whether it is current, replaced by a newer one (and by which one, and when), or ended outright; the same status is in the REST and MCP response for anyone building on the API. The dashboard shows it too: a memory's sheet reads "True from ... until ..." or names "Replaced by" with a link to the newer memory, cards and recall results carry a Replaced, No longer true or Needs a check chip, history names each validity change by its own cause, and the graph dims a replaced or ended memory, with a ring in its legend.
- A new fact that contradicts an older one no longer marks the older one "wrong": it closes the older fact's own validity window and keeps it as history, so asking what was true on a past date still gets the right answer. Marking a memory "wrong" is now reserved for something that was never true, or a plan that was cancelled, and doing so makes any memory it had replaced current again.
- Ask "what was true on such-and-such a date" and recall answers as of that date, including facts later corrected, each labelled as a belief that was later retracted rather than shown as the answer.
- The nightly pass that flags a memory as possibly out of date now waits longer for a fact that rarely changes (90 days) and less long for one that changes often (14 days), and flags a memory immediately once a date you gave it has passed. The "may be out of date" review lists why: not confirmed in a while, its date has passed, or it was built on a memory that was later marked wrong.
- If a memory you built on gets marked wrong later, anything built on it is flagged for a second look, not deleted or blocked.

**Self-protecting quarantine**

- A memory that looks like an instruction to an AI, contains hidden text, changes what your AI tools always see, arrives as part of an unusually large burst of writes, or is too long to check automatically, is held out of recall automatically. The AI tool that wrote it is told why at once, and the user can release it with "undo" once they have read it. Nothing is ever released automatically.

**Standing instructions, decisions and commitments**

- Ask your AI to remember something "whenever a topic comes up" and it becomes a standing instruction: it fires inside relevant searches from then on, without you repeating it. The dashboard lists every standing instruction and whether it is currently firing.
- A decision you make, with how confident you were, can be brought back up for review later and its outcome recorded (right, wrong, mixed, or too early to tell). Over time the dashboard shows how well your stated confidence has tracked what actually happened.
- Something someone owes you, or something you owe someone else, is tracked as an open commitment with a due date, and shows up in your due items and in the dashboard's commitments list until it is marked done.

**Recall log and implicit feedback**

- Recall can log the searches it runs and which of the results you opened afterward, entirely for improving future search quality. It is off everywhere by default; turning it on is an admin setting, and even then it samples at most about 200 searches a day and keeps them for 30 days.

**Search**

- Search records which memories it showed with one database call instead of one per result, so a 20-result search makes up to 19 fewer database calls.
- Searches built around a common word now read about 65 to 73% fewer database rows. A heavy solo brain of 10,000 memories now uses about 62% of the free plan's daily database reads, down from about 91%. Search results and their ranking are unchanged.
- Recall can now say why a memory came back. Ask for it with `explain: true` on the MCP `recall` tool, or `explain=1` on `GET /recall`. The MCP tool adds one line under each result, for example `why: meaning #2 · keywords "gatewright" (rare) · canonical · recent (Sep 20) · reranked up`. The REST API adds a `why` object per result: its rank in the meaning search, the keyword terms it matched (with how rare each is), the ranking multipliers applied (recency, frequency, importance, tag boost), the reranker's percentile, the link it was reached through, and which result slot it took. It is off by default, results and their order are identical either way, and it uses no extra database queries or AI calls.
- Every recall now comes back with a short `receipt`, in the MCP reply and as a `receipt` field on `GET /recall`. It costs nothing extra to get, and an agent can name it when it answers from a specific search, so you or a later conversation can trace the answer back to it.

**Agents**

- Agents can ask for a short brief of due items, open commitments, stale memories, and pending insights, optionally scoped to a project. The dashboard brief also accepts a project filter.
- Agents can resolve a specific task, due date, stale fact, or pending insight when the user says what to do.
- Agents can read the latest existing project or tag digest without starting a new summary or model call.
- Agents can inspect who changed a memory, through which channel, and its supersedes links.
- The session-start brief reads only the rows of its own queues, so it stays cheap on a large brain, and it lists only items you can act on. History for a shared memory starts at the moment it was shared unless you wrote it.
- Every AI tool's session-start message now names what changed since last time: how many memories were edited, by which tool, and when, with a burst of related changes counted together. You can say "undo all" to reverse a burst, from chat or from the dashboard.

**Dashboard**

- A new "Changed by AI tools" panel on the home screen lists recent edits, groups a burst of related ones together, and lets you undo one change, undo a whole group, or release a held one, without leaving the panel.
- Standing instructions have their own list, showing whether each one is currently firing or held back, and why.
- Decisions you logged have their own review queue, with your stated confidence next to how things actually turned out over time.
- Commitments (something owed to you, or by you) show up alongside due items until they are marked done.
- A held memory shows a banner with the reason and a Release button. Nothing is held silently.
- A held memory's sheet no longer also suggests Index now. It is out of search by policy while held, not because it needs indexing.

**Desktop app**

- The Worker update screen now shows what changed for a major version. For 4.0: "Changes to your memories are now recorded, so you can undo them in the dashboard or by asking your AI. Forgotten memories wait in the trash for 14 days before they are removed for good. Edits made before this update were not recorded, so undo starts from today." Shown to the brain's owner only, and the Done screen adds a line reading the brain's actual trash retention once the update has finished.
- Advanced Settings has a new "History and trash" section: how long forgotten memories wait in the trash (7, 14, 30 or 90 days) and how many changes are kept per memory (10, 20 or 50). Owners and admins can change these; members see them read-only, with a line saying who can change them.
- The app's self-update dialog now says that 4.0's features arrive once the Second Brain itself is updated. English: "Second Brain 4.0 adds undo and a history of changes for every memory. Forgotten memories now wait in a trash for 14 days, by default, before they are removed for good. You get these once your Second Brain itself is updated; this app update alone does not bring them. If you own your Second Brain, the app offers that update when it next starts (not for Second Brains on a custom domain). If someone else owns it, they update it for everyone." Italian: "Second Brain 4.0 aggiunge l'annullamento e la cronologia delle modifiche di ogni ricordo. I ricordi dimenticati ora restano nel cestino per 14 giorni, per impostazione predefinita, prima di essere eliminati definitivamente. Queste novità arrivano quando viene aggiornato il tuo Second Brain: il solo aggiornamento dell'app non basta. Se il Second Brain è tuo, l'app ti propone l'aggiornamento al prossimo avvio (non per i Second Brain su un dominio personalizzato). Altrimenti lo aggiorna il proprietario, per tutti."

**Upgrading from 3.7**

- The database schema updates itself automatically the first time 4.0 runs: no manual migration step, and no existing memory is rewritten or rescored.
- The recall log is off by default on every brain, new or upgraded; turning it on is an explicit admin choice.
- A batch of new admin config keys ships with this release, for trash and history retention, staleness thresholds, quarantine sensitivity, standing instructions and decision review. Every one keeps its shipped default until you change it, so an upgrade changes nothing on its own.
- Rolling back to 3.7 after using 4.0: 3.7 does not know the `quarantine:` or `edited-canonical:` tags. A held memory would be readable again in 3.7, but only by keyword search, since a held memory is never given search vectors.

**API and MCP contract changes for 3.7 clients**

- `forget` no longer deletes immediately: the memory moves to trash and stays there for 14 days by default (see "Trash and undo" above). A client that treated `forget` as final should treat it as reversible instead.
- Permanent delete is a separate, REST-only step (`POST /forget` with `permanent: true` and `confirm` set to the id): no MCP tool exposes it. It also requires the trash row's own `nonce`, read from the trash listing, so a stale id alone no longer deletes anything.
- Reply wording changed on several tools that report a memory could not be found or acted on (see "Trash and undo" and "Time and validity" above for the current text); a client that pattern-matches an exact reply string should match on structure or a stable prefix instead.
- A memory over about 128 KB is now refused rather than accepted: REST returns 413, and the MCP reply says so and asks for the memory to be split (see "Saving" above).
- More than 40 MCP writes from one identity inside a 10-minute window are held for review rather than saved outright, as part of the burst detection under "Self-protecting quarantine" above.
- New optional fields this release adds to existing tools and routes (among them `valid_from`, `valid_until`, `volatility`, `nonce`, `permanent`, `confirm`, `to_version`) now return a 400 when given the wrong type, rather than being silently ignored.
- Every recall reply now carries a short `receipt` suffix (see "Recall log and implicit feedback" above); existing fields are unchanged, so this is additive, not breaking.

## [3.7.0] — Search that puts the right answer first

**Search**

- Search puts the best match nearer the top more often. After the usual keyword-and-meaning search picks its candidates, a second ranking step (the `bge-reranker-base` cross-encoder on Workers AI) re-reads the closest ones against your question and reorders them. It runs only when the top results are close, and never for a search containing an identifier (a version, file name, ticket number, date or `snake_case` name), which keyword search already answers. On our test set of 1,683 questions the rank of the right answer improved clearly (MRR@10 up 0.058, 95% interval 0.049 to 0.067), most of all for searches built around a rare word (MRR@10 0.58 to 0.86) or a few common words (0.61 to 0.84). Questions worded completely differently from the memory are only slightly better. No kind of search we test got worse on average.
- The ranking step is on by default and costs about 0.4 extra Workers AI calls and about 0.2 neurons per search on average (in our tests it ran on about two searches in five), so 1,000 searches a day use about 200 of the free plan's 10,000 daily neurons. How long it takes on Workers AI has not been measured yet; a search waits at most 1.5 seconds for it. It switches itself off when it fails or is slow: it turns on only after a self-check passes (repeated about weekly, and failed if the model answers too slowly), and three failures or timeouts in a row turn it off for six hours. Whenever it is off, fails or times out, search returns exactly the order it would have returned without it. `RERANK_MODE` (`off`, `on`, `auto`, default `auto`) is an admin setting in the config API; `off` restores the previous ranking exactly.
- Searching for identifiers with underscores, such as `DATABASE_URL` and `ERR_TLS_90412`, now finds the matching memories.
- Questions phrased the way people and AI agents actually ask now find their subject. In "Tell me all about Dana" or "User wants to prepare for a meeting with Dana — what should I know about her?", words that only frame the request (user, wants, tell, should, know, and similar) no longer count as search terms, and a rare name in the question always reaches the ranking even when the rest of the question is made of very common words. A single rare word on its own ("gatewright") now ranks the memory that contains it first.
- An identifier written next to Chinese, Japanese or Korean text without a space, such as `SB-024の決定`, is now searched as the whole identifier (`sb-024`), the same as when a space is typed. Thanks to @oudouusa (#377).
- Older memories are found on large brains. A search containing a short word ("io", "id", "k8") or several very common words used to be answered from only the newest 500 matches, so an old memory matching on those words never appeared once a brain passed a few thousand memories. Those searches now rank through the index like any other, and the short word still counts toward the ranking.
- Those searches also read far fewer rows: on a 20,000-memory brain a search with a short word reads about half as many rows, and the average search about 11% fewer, so the free plan's daily limit goes further on large brains.
- Searches read far fewer database rows when loading candidate memories, so growing brains stay within the D1 free tier much longer. Workspace visibility remains enforced.
- Searching a brain with many long notes (session logs, transcripts) costs far less compute. A search used to read every candidate note in full just to see where the words sit; the database now reports that and sends back no note text. On a test brain where one note in five is 20-100 KB, a search fell from about 90 ms of Worker CPU on 3.6.0 to about 11 ms, measured locally (not yet on Cloudflare); brains of ordinary short notes are unchanged. The same change stops a search from asking for the same candidate rows twice when it plans two passes.
- Searches no longer spend AI calls guessing topic tags. They return faster and use far less of the Workers AI allowance.
- A thin, generic memory that happens to share two words with your question can no longer take the last result slot from a strong answer. Recall keeps one slot for a memory linked to (or sitting just behind) the ones it found; a memory that reached that slot on keyword matching alone now has to cover most of what you asked for, not a word or two of boilerplate. Memories the semantic search itself ranked, and memories reached through a link, are judged as before.
- The search that follows links between memories now starts from the memories the semantic search actually ranked. It used to share one fixed number of starting points between semantic and keyword matches, and keyword matches won nearly all of them, so a memory the semantic search had found could be left out of the link search entirely. Each side now gets its own starting points. Only questions that follow links do any extra work, and they read about half a percent more rows to do it.
- Asking for more results no longer reshuffles the top ones. Search used to size its candidate pool, its diversity pass, and the result slots it reserves for linked memories by how many results you asked for, so the first five of a 10-result search could differ from a 5-result search. A 5-result search returns exactly what it did before, and a larger request now continues that list: up to 20 results, the top ones are the same whatever number you ask for, including when some memories are hidden from you (another workspace, a filter, or a tag that keeps a memory out of results). Linked memories take fixed places in the list (the fifth, and the tenth), so a request for fewer than 5 results usually includes none and one for 6 to 9 usually includes one; when some memories are hidden, a linked memory can move up into a shorter request. A request larger than the list it can rank now draws the rest from a deeper semantic search instead of returning fewer than you asked for.

**Saving and backups**

- Very long memories (a thousand or more pieces) now save and delete in Vectorize-sized batches, and searching for near neighbors when you save a note no longer lets one long memory fill every slot.
- Backups (`/export`) now list memories oldest first, and restoring (`/import`) accepts a backup in either order, so a restored brain keeps the same search behavior as one built by saving memories one at a time.

**For contributors**

- A recall evaluation, `npm run eval:recall`, runs the real search pipeline against a fixed, fully synthetic set of 1,751 questions in more than 1,400 independent groups. It reports quality for each kind of search (exact identifiers, CJK, rare, common and short words, paraphrase, linked memories, long notes) and cost (D1 statements and rows read, AI calls, neurons), and ends in a PASS, FAIL or INCONCLUSIVE verdict with confidence intervals. It needs no Cloudflare account: embeddings and reranker scores come from pinned open-weights models run locally and are replayed from a committed cache, so it runs offline. Continuous integration runs a fast synthetic smoke check on every pull request; the full evaluation, including a lock test that fails whenever a change alters default search ranking without a deliberate re-lock, runs by hand with `npm run test:eval:full` (or the manual `eval-full` workflow) before merging a ranking change. `src/ARCHITECTURE.md` describes it.

## [3.6.0] — Search that finds the exact thing

**Search**

- Search now finds the hard things: exact names, ticket numbers, versions, and phrases in any language, even when they sit in old memories. A rare match buried under years of newer memories used to be cut from the candidate window before ranking ever saw it; matches now rank by relevance.
- Finding those exact matches is dramatically faster and cheaper, and stays that way as the brain grows, so the free plan's daily limits stay comfortable. Saving a memory costs one extra small row; the savings come on every search.
- Upgrading is automatic and needs no action. New installs use the index immediately; existing brains build it over nightly runs and keep the previous search until theirs is complete and verified. No API or MCP tool changed, so no client needs updating.
- Semantic (vector) search is unchanged.

## [3.5.0] — Brief, reminders, and push notifications

**Brief and open loops**

- The resurface card now excludes memories that were only true in the moment (episodic) and commitments already marked done, prefers whatever shares one of today's top topics, and never repeats the same pick within 30 days. A Dismiss control retires a pick for good instead of only hiding it for the session.
- A new open-loops queue tracks commitments (entries tagged "task") that have no completion signal yet, with Done and Not a task actions on each one. The home board shows up to three with a "See all" sheet for the rest, and the attention count already on the brief folds loops in alongside unindexed and stale memories.

**Reminders and due dates**

- Memories can now carry a time anchor. `remember`, `append`, and capture accept an optional `when` (a date or datetime); a free regex pass also catches unambiguous absolute dates written in the content itself ("Sep 30", "9/30/2026") at capture time, no explicit `when` required.
- A nightly pass asks the model to judge open commitments and volatile memories that neither of the above anchored — phrases like "next Friday" or "end of month" — and only keeps a confident, near-term answer. A dry-run endpoint previews its verdicts without writing anything.
- A new due feed lists what is overdue and what is coming up in the next two days, with Snooze (tomorrow or next week) and Not a commitment actions on each item.
- Date-only reminders now anchor to midnight in the brain's own configured timezone rather than UTC, so "due Sep 30" lands on the calendar day it was meant to, DST included.

**Push notifications**

- Second Brain can now send a push notification when something becomes due. Turning it on takes two taps in the Notifications section of the menu — no server setup, no keys to paste — and a content-free option keeps the memory's text out of the notification itself, sending only that something is due.
- Reminders are checked and sent hourly, encrypted end to end, and capped at three notifications per device per run so a backlog cannot flood a phone.
- Tapping a reminder opens straight to that item in the due sheet, reliably, whether the app was closed or was already open in the background — a background-only tap used to just focus the app and do nothing.
- A mobile browser that cannot receive push notifications at all until Second Brain is added to the Home Screen now says so and shows exactly how, instead of a dead-end "not supported" message. Chrome and Edge on Android offer a one-tap native install; everyone else gets the right two or three steps for their browser.

## [3.4.0] — Projects

**Projects**

- Memories can now belong to named projects. A project is a workspace-bound registry entry (slug, display name, description, archived flag); membership is a reserved `project:<slug>` tag on ordinary memories, so every existing filter, recall, digest, and graph path understands it with no re-indexing and no data migration.
- Aliases adopt existing memories retroactively: a project can claim plain tags you already use, and every project filter matches them alongside the explicit tag. Years of old memories join a project with zero row rewrites.
- New REST surface: `GET/POST/PATCH/DELETE /projects`, plus a `project=` parameter on `POST /capture`, `GET /list`, `GET /recall`, `GET /digest`, and `GET /graph`. Unknown slugs on reads return `404` with up to ten `known_projects`; capture auto-creates silently.
- New MCP tool `list_projects`, and a `project` parameter on `remember`, `recall`, and `list_recent`. `remember` silently registers a project the first time it is named; `recall` reports an unknown slug loudly instead of returning an empty result. Tool descriptions teach the four-axis model: workspace is who can see it, project is what it is about, tags are free-form facets, source is where it came from.
- The dashboard gains a Projects tab: create with a live slug preview, browse each project's memories, edit aliases with tag suggestions and counts, generate a project digest on demand, see prompt-capsule slot status, archive with undo, and delete with the guarantee that memories are kept — only the grouping is removed. The composer gets a project picker and the Memories and recall views a project filter; the graph clusters by project first.
- Nightly compression now writes per-project digests, one workspace at a time using only that workspace's own registry row, at the same eligibility threshold as topic digests.
- Prompt capsule project ids are now registered project slugs, enumerable and validated, while unregistered ids keep serving exactly as before.
- Backups carry projects: `GET /export` is a version 3 payload with a `projects` array and `POST /import` restores names, descriptions, aliases, and archived status. Version 2 and unversioned files still import.
- Claude Code hooks derive a Worker-legal project slug (dotted repo names like `next.js` no longer fail capture), keep the raw name as a tag, pass `project` on capture and recall, and fall back gracefully when the project is not registered yet.

**Fixes**

- The `/digest` error message now states the real eligibility threshold (10 entries); it previously claimed 20.
- `GET /tags` accepts `counts=1` to return per-tag memory counts, with an `X-Counts-Approximate` header when the scan is capped; CORS now exposes `ETag` and `X-Counts-Approximate` for cross-origin dashboards.
- The 64-tag capture cap governs caller-supplied tags only; worker-added `project:` and `volatility:` tags no longer make a previously valid capture fail.
- `/projects` answers unsupported methods with `405` and an `Allow` header.

## [3.3.1] — Fixes from the integration review wave

**Integrations**

- The connected row no longer states where a connection's memories land as though it were true of everything already synced. It now describes the setting itself — "New memories from this source go to the shared team layer" — which is what the layer actually governs, since changing it affects future syncs only. Members see the same sentence an admin does, without needing the admin-only caveat beside the control to make sense of it (#350).
- A sync running while memories are being moved between layers no longer reverts the move. When a mirrored page changes upstream, its vectors are re-embedded into the workspace the memory currently lives in rather than the one the sync was configured for, so a memory moved into the shared layer stays findable there by everyone who should see it (#351).
- Concurrent writes to an integration's stored record no longer overwrite each other. Every partial update now applies to a freshly read record instead of to a copy loaded when the sync started, so a layer change made during a long sync survives it. KV offers no compare-and-swap, so this narrows the window from the length of a whole sync to the gap between one read and one write rather than closing it entirely (#348).
- Moving an integration's memories now reports what the server already knew. A drain that stalls says how many memories had moved instead of claiming none had; a layer change detected mid-move says how many landed in the previously confirmed layer before it stopped; and a memory whose vectors are absent from the index is counted as needing repair rather than reported as searchable in its new layer (#355).
- The activity feed's `integration_memories_moved` event records errored and unsearchable counts alongside the successes, so the audit trail cannot report "moved 10" for a run where three could not be re-indexed (#355).
- Sync planning reads an integration's item map by own property, so an external item whose id happens to match a built-in JavaScript property name is treated as new work rather than as something already mirrored (#368).

**Recall and chat**

- An answer containing the literal text `[DONE]` is no longer swallowed. Both the Worker and the dashboard treated that text anywhere in a streamed line as the end-of-stream marker and dropped the whole line; the marker is now compared against the complete data payload instead. Streamed lines without a space after `data:` are parsed correctly now too (#353).
- Recall no longer diagnoses a missing Vectorize index whenever a search fails. A failed query does not establish why it failed, so both the REST and MCP messages now say that semantic search was unavailable or incomplete and offer the missing index as one possible cause rather than as the answer (#352).

The desktop app is released at this version alongside the Worker; it has no changes of its own in this release.

## [3.3.0] — Moving an integration between layers

**Integrations**

- An admin can now move a connected integration between the personal and shared team layers without disconnecting and reconnecting it. The connected row's provenance line gains a select next to it, admin-only, preselected to the integration's current layer; changing it takes effect immediately and only affects where future syncs land — it does not move memories already synced, which is what the next entry is for (#346).
- The brain's owner can now move memories a connection already synced into its current layer, in place — ids, content, authorship and edges are preserved, and vectors are re-stamped so scoped recall finds them in the new layer immediately. It runs as a bounded, resumable drain (own memories only, one batch at a time), reports moved/already-there/missing/refused counts separately, and is owner-only: mirrored memories live in the owner's own workspace, so anyone else is refused with a reason rather than told "moved 0" as if it had worked (#347).

**Worker endpoints**

- New: `POST /integrations/:provider/layer` sets where a connected integration's future syncs land, without a reconnect. Admin only.
- New: `POST /integrations/:provider/move` moves the memories a connection has already synced into its current layer, one bounded batch per call, resumable from a cursor the response returns. Owner only.
- `GET /integrations` now reports whether the caller is the brain's owner, so the dashboard can show the move only to someone who can actually use it.
- Two new admin events in the activity feed: `integration_layer_changed` and `integration_memories_moved`.

## [3.2.1] — Scoped keyword recall fix

**Fixes**

- Keyword recall no longer lets memories you cannot read consume your candidate limit. Multiple search terms were combined with `OR` without grouping, and because SQL binds `AND` more tightly than `OR`, a filter that followed applied only to the last term: on a team brain the workspace scope was enforced against one term instead of all of them, and the same held for the time window on a dated query. Rows from other people's workspaces were discarded after the fact, but they had already filled the candidate window, so real matches were pushed out of it before scoring. The alternatives are now parenthesised whenever a filter follows. Recall with a single term, or with no filter at all, produces byte-identical SQL to before (#342).

This is a Worker-only patch. It ships with the next desktop app release rather than one of its own.

## [3.2.0] — Dashboard and installer redesign

**Dashboard redesign**

- The dashboard has a new look, in a lighter, warmer visual system that carries through both light and dark. Sora and DM Sans are now self-hosted with the app instead of loaded from Google Fonts.
- Recall and Remember are no longer separate tabs. One command bar reads what you type and guesses whether you are asking a question or saving a memory, always shows that guess before acting on it, and is one tap away from being overridden.
- The home screen is a board of panels built from your own data: things that need a decision (pending insights and aging claims on one thread, oldest first), how your memories connect (a graph preview clustered by topic), what you keep coming back to (your most-recalled memories), last night's maintenance run, upkeep chores, your connected sources and when each last synced, your prompt capsule, memories worth re-reading, your most-used topics, and a breakdown of the kinds of links between memories.
- Four tiles across the top of the board show your memory count, connections, recalls, and contradictions settled at a glance.
- The "Memories over time" chart now breaks activity down by source, with 30-day, 90-day, and 1-year ranges and a table view of the same numbers.
- The chart, the most-recalled panel, and last night's panel are backed by three new Worker endpoints, listed below; an older Worker still runs the dashboard, it just does not show those three panels yet.

**Installer restyle**

- The desktop installer now uses the same design system as the dashboard, with self-hosted fonts, dark mode, and clearer copy.

**Worker endpoints**

- New: `GET /stats/activity?days=N` returns per-source capture counts by day, for the dashboard's activity chart.
- New: `GET /stats/recalled?limit=N` returns your most-recalled memories, a running total of recalls, and a running total of contradictions settled in your favor, for the dashboard's "what you keep coming back to" panel.
- New: `GET /stats/night` reports what last night's maintenance run did (links inferred, digests written, claims flagged as aging), read from a per-workspace summary the nightly cron now writes.
- `GET /brief`'s resurfaced memory now includes its `source` and `tags`.

**OAuth pages**

- The OAuth sign-in and sign-in-error pages (`/oauth/authorize`) now use the dashboard's design system: Sora/DM Sans loaded from same-origin `/fonts/`, the brand lockup image in place of the circular brain glyph, and light/dark tokens matched to `prefers-color-scheme`.

## [3.1.0] — Prompt Capsules

Contributed by @oudouusa.

**Prompt Capsules (#329)**

- New: `GET|HEAD /prompt-capsules/core`, `GET|HEAD /prompt-capsules/projects/<id>`, and the `get_prompt_capsule` MCP tool return a deterministic, read-only prompt prefix built from canonical memories tagged `capsule:core` or `capsule:project:<id>` plus one `capsule-slot:<slot>` each, with a strong `ETag` and `304` support.
- Slots are emitted in a fixed order inside a 12,000-character budget; a slot that does not fit is omitted whole together with every later slot, and ambiguous or malformed definitions are skipped and reported without discarding unrelated slots. Empty or partially invalid responses have `complete: false`; `populated` distinguishes empty results.
- Capsule bookkeeping tags are reserved: they never appear in `/stats` or `/brief` topic lists, never become digest members, and replacing an entry's tags with a new `capsule:` or `capsule-slot:` tag drops the old ones.
- Capsule bodies are served from a per-workspace KV cache (one-hour orphan TTL; normally 24 TTL refresh writes/day for an unchanged hot target after propagation) keyed by an authoritative opaque D1 revision. Entry triggers advance the revision atomically on every capsule-tagged insert, id/content/tag update, workspace move, or delete, while ordinary entry writes leave it alone. A missing revision is initialized randomly rather than mapped to a reusable sentinel, so D1 restore/import cannot address a future cache key. Candidate rows and their revision are read in one D1 batch transaction, closing concurrent update and Time Travel ABA races. Empty caller-selected project ids are not cached, bounding KV key/write amplification; empty core is cached because it is one fixed target per workspace. A cached request reads one indexed D1 row instead of every row in the workspace, and KV eventual consistency can cause a rebuild but cannot revive a body from before an edit or share change. A capture carrying capsule tags is stored as its own row even at the duplicate-block threshold. Missing status starts as draft and classification cannot auto-publish it; protected contradictions are demoted to draft. MCP `update.tags` supports re-slotting. REST/MCP capture and update bound tags to 64 strings of 128 characters. A partial capsule-only index prevents missing-project reads from scanning ordinary memories. Installed trigger bodies are checked and repaired transactionally, with revision invalidation also when a trigger was missing. The candidate query explicitly selects the capsule index; NUL-containing rows cannot publish a truncated prefix.
- Upgrade warning: `capsule:*` and `capsule-slot:*` reserve previously user-defined namespaces. Review existing canonical rows before gateway use. Shared malformed, duplicate, and oversized definitions are skipped and reported; authors/admins can repair via MCP `update` or unpublish with `set_status`. Other members gain no editing authority. Personal oversized content still returns 409, and the 200-candidate resource limit remains explicit.

## [3.0.0] — Team Edition

### Shipped in v3.0.0

**Team Edition (single shared team per brain)**

Second Brain can now be a team's memory without stopping being yours. Every person gets a **Personal** workspace that nobody else can read, plus a **Shared** layer visible to the team, on one Worker with no separate team deployment.

- Personal and Shared (`company`) memory layers; personal memories are private by default and only enter the Shared layer when someone deliberately shares them.
- Member management with invite tokens, last-seen timestamps, and per-member capture visibility set as an admin policy with per-member override.
- An owner can declare a brain a team before anyone is invited; real membership overrules any stored team mode.
- Sharing moves one canonical memory rather than making a copy. Its author remains visible, and only the author or an admin can edit, delete, or un-share it.
- Author lock prevents a team member from editing or deleting another member's memories.
- Team directory: a member sees the team, its people, and their own capture default.
- A member can set their own capture default; the composer's layer control is explained to a new team member with a dismissible onboarding coach mark.
- Capture-default controls are pinned to their own keys and shared through one select helper.
- Dashboard team panel: members, roster, activity, rename team, share and un-share from the UI. The roster no longer holds the memories list hostage.
- Dashboard: memories multi-select with bulk share and a shared-badge/payer layer chip; admin activity section with CSV export.
- Team-scoped insights with an optional company weekly insight pass (off by default) and a per-team toggle; the insight novelty floor is keyed to the workspace.
- Integration lines and provenance are gated on team mode, and a member is told who connected an integration and where it lands.
- MCP and REST tools accept optional `workspace` (`personal` | `company`) on reads and writes.
- MCP `list_teams` and `GET /team/workspaces` list the teams a caller belongs to (v3.0.0 returns one team per brain).

**Security and tenancy**

- Identity is resolved at the API edge, and every read and write is scoped to the caller's workspace and membership.
- Personal memories are invisible to the team; shared memories are visible to all members; scoped recall searches only what the caller can see.
- Graph walks cannot traverse a memory the reader cannot open.
- Admin reads are scoped so an admin sees only the team data they are authorized to manage.
- Vectorize vectors are stamped with `workspace_id` and queries filter by the readable set; vectors are re-stamped on share and un-share so they stay in the correct layer.
- The app asks the brain who is holding the token instead of guessing from a Cloudflare login.
- OAuth replaces query-string tokens for MCP (v3); query-string authentication is refused.
- Imported entries and edges carry the importer's workspace.
- Explicit links stay within one layer and are filed where their author can see them.
- Multi-team write ambiguity is resolved with an optional `team` workspace id on capture, share, recall, list, graph, and digest.

**Admin and compliance**

- `GET /team/activity`: a single paged feed merging the `admin_events` and `entry_events` audit trails.
- Every team administration action (add/remove member, share/unshare, rename, capture defaults) is recorded in `admin_events` with timestamp and actor.
- Integration connects and disconnects are recorded in `admin_events`.
- Team configuration select helpers reload on change; team-insights toggle is routed through the shared config select.
- Admin activity body guard and bulk bar team gate enforced.
- Health endpoint surfaces Vectorize degradation status.
- Member last-seen timestamps visible to admins.

**Scope and isolation hardening**

- Scope checker rebuilt with an allowlist of safe clause shapes; evasive patterns (negation, wrapped SQL, dotted table names) are now rejected.
- Outer-join detection prevents scope clauses that reduce to a nulled column.
- Graph subrequest bound re-pinned to match current scope-checker output.
- Tag summaries scoped at the row level, not the title.
- Activity feed memory arm scoped to the row.
- Negation and wrapped SQL are no longer treated as safe by the scope checker.

**Recall in any language (#326)**

- Hybrid recall's keyword arm now understands Japanese, Chinese, and other scripts written without spaces, plus full-width and half-width compatibility forms. Such queries previously fell back to semantic search alone without saying so.
- Mixed queries such as `Cloudflare 認証方式` keep both halves for ranking and for the embedding.
- Recall snippets find a query term written in full-width form and cut on CJK sentence ends.
- Team-scoped recall (`workspace=` / `team=`) narrows the keyword arm too, so a scoped recall no longer spends its candidate window on rows the scope then discards.
- Desktop app: a routine "update your brain" keeps a migrated brain on its migrated search index.
- Desktop app: a **Multilingual** reading (`@cf/baai/bge-m3`) in the embedding picker, on its own search index. The storage warning now costs a move between same-size models correctly.

**Claude Code hooks (#327)**

- SessionStart recall sent `?q=`; the route reads `query`. The hook printed nothing on every session start since it shipped.
- SessionEnd parsed stdin as the transcript; Claude Code sends a `transcript_path`. Sessions were never captured. The hook now reads the JSONL transcript, keeps only human-readable turns, and captures behind a content gate.
- Hooks now exit 1 with one stderr line on any failure; Claude Code hides stderr from exit-0 hooks.
- `install.sh` reconciles instead of appending, refuses a malformed settings.json, sets the SessionEnd `timeout` the 1.5 s hook budget requires, and keeps credentials in `~/.config/second-brain/config.json` rather than the hook command line.
- New: `install.sh --check` and `--uninstall`.
- Session capture redacts credentials from the body before sending it. Your own token, `Bearer` values, `sk-`/`ghp_`/`github_pat_`/`xoxb-`/`AKIA`/`AIza` key shapes, PEM private keys and `TOKEN=`-style assignments are removed, while UUIDs, commit SHAs, paths and ordinary prose are left intact.
- SessionStart caches the block it printed and re-emits it on compaction, so compaction costs no recall at all; it falls back to a live recall when there is no cache or it is over 24 h old.
- New: `install.ps1`, a PowerShell installer for Windows machines where Claude Code runs hooks under PowerShell rather than Git Bash.
- Worker: a Claude Code transcript is never merged into, never replaces, and never deprecates a memory written by any other source; it is stored as a duplicate-candidate or a draft instead. Transcripts are excluded from insight synthesis.
- Worker: capturing a near-duplicate of a protected memory (importance ≥ 4 or canonical) now stores the newcomer as a duplicate-candidate. It used to report success with an id that did not exist.

**Knowledge graph quality**

- Capture-time inference now draws typed edges (`follows`, `caused_by`, `decided`) in addition to generic `relates_to`, improving traversal and recall relevance.
- Junk-link suppression prevents near-duplicate confusion from creating misleading graph connections.
- Update and merge paths now re-infer edges so the graph stays current when content changes.
- The nightly backfill can emit `follows` when the entry's kind is already classified.
- `GET /stats/graph` endpoint for graph health observability (admin only).
- MCP `link` tool description now explains each edge type and direction.
- The dangling sweep runs weekly instead of nightly (~7× cheaper amortized).

**Desktop and installer**

- Installer offers team-mode onboarding: existing-brain users choose team mode once during connect; the choice is a true one-time decision.
- Installer provisions the company insight schedule from the manifest.
- `install.ps1` (PowerShell) mirrors `install.sh` for Windows environments.
- Desktop typecheck and Rust tests now run on every PR.
- Routine "update your brain" keeps a migrated brain on its migrated search index instead of re-creating it.
- Cost-picker notices are no longer contradictory for migration-level changes.

**Installer onboarding redesign**

- Every setup screen now opens with a real community quote (Product Hunt, Reddit) set at headline size in the installer's serif, attributed to its author and source, with a trust strip at the foot (two minute setup, free and open source, your data, your account). The quote rotates per screen and stays stable while you work.
- A step rail on the left of the window shows numbered progress (Start, Password, Connect, Build, Tools, Details) and lets you jump back to completed steps. Under 900px of width it collapses to a compact strip above the content.
- Ridge, the installer mascot, now uses the official animated art and reacts to what you do: speech anchored to the button you just pressed, live reactions on every screen, dismissible bubbles, and a warm register in English and Italian.
- A full visual pass across every installer screen: consistent design tokens, Lucide icons throughout, no emojis, and copy rewritten to ninety characters per line or fewer.
- The layout is responsive from a 760 by 560 window up and keeps the primary button reachable without scrolling; verified in English and Italian with measured DOM probes.

**Bug fixes**

- Admin lockout guards are atomic; email uniqueness and tombstone guards hardened.
- Integration purge no longer deletes a colleague's memories.
- Re-embed repairs no longer detach vectors from their workspace.
- One member's tags no longer reach another.
- Toast text is readable in light mode; team panel contrast, overlap, truncation, and tap targets fixed.
- Bulk selection no longer outlives the list it is over.

**Upgrade**

- Existing v2 memories become the owner's personal workspace. Nothing is exposed to the team automatically.

### Internal plumbing (not user-facing in v3.0.0)

The codebase supports multiple company workspaces per member (many-to-many memberships, `team` query/body parameter, scoped recall). **v3.0.0 does not expose multi-team in the dashboard, admin UI, or provisioning flows**; each brain still has one shared team. Backlog: [GitHub issues labeled `multi-team`](https://github.com/rahilp/second-brain-cloudflare/issues?q=label%3Amulti-team).

AI clients: on v3.0.0 team brains, `list_teams` returns one entry; omit `team` unless more than one team is returned.

### Migration notes

- Re-run `./scripts/connect-ai-clients.sh` after upgrade to refresh `AI_Instructions/*.md` and the Cursor rule.
- OAuth replaces query-string tokens for MCP (v3).
- Vectorize index must exist for semantic recall; keyword recall continues without it.
