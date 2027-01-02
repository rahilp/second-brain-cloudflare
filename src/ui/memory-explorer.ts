/**
 * Memory Explorer: a read-only MCP Apps view attached to explore_memory only.
 *
 * Hosts that render MCP Apps (Claude on the web and desktop, ChatGPT) show it
 * beside an explore_memory result. It is kept off list_recent, which agents
 * call on their own to orient, so the panel opens only when the user asks. It browses and searches memories through the
 * read tools only (see EXPLORER_READ_TOOLS), opens one in full with get, and
 * can hand a selection to the chat: "Ask about this" posts it as a visible user
 * message (ui/message), "Add to my next message" attaches it quietly
 * (ui/update-model-context). Each shows only when the host offers it. Hosts that
 * do not render MCP Apps ignore the resource and the tool's _meta, and read
 * explore_memory's text: the recent list, as list_recent returns it.
 *
 * Ported from the Memory Explorer in yusoofsh/secbrain (MIT), by @yusoofsh.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createHostBridge, EXPLORER_READ_TOOLS } from "./bridge";
import { explorerStyles } from "./styles";

export const MEMORY_EXPLORER_URI = "ui://second-brain/memory-explorer-v1.html";
export const MEMORY_EXPLORER_MIME = "text/html;profile=mcp-app";

/** Set on explore_memory only. `openai/ui` is an optional extra that other hosts ignore. */
export const memoryExplorerToolMeta = {
  ui: { resourceUri: MEMORY_EXPLORER_URI },
  "openai/ui": { entrypoints: [{ type: "global" }, { type: "thread" }] },
};

export function registerMemoryExplorer(server: McpServer): void {
  server.registerResource(
    "memory-explorer",
    MEMORY_EXPLORER_URI,
    { mimeType: MEMORY_EXPLORER_MIME, description: "Second Brain Memory Explorer: browse, search and select memories (read only)" },
    async () => ({
      contents: [{
        uri: MEMORY_EXPLORER_URI,
        mimeType: MEMORY_EXPLORER_MIME,
        text: memoryExplorerHtml,
        _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true } },
      }],
    }),
  );
}


// The page script. It writes text with textContent only, never markup, and
// calls tools only through the bridge's allowlist. `__name` covers the helper a
// bundler with keepNames inserts into the embedded bridge function's source.
const pageScript = String.raw`
const __name = (f) => f;
const createHostBridge = ${String(createHostBridge)};
const ALLOWED = ${JSON.stringify(EXPLORER_READ_TOOLS)};
const HELD_PREFIX = /^(Held out of recall|held:)/;
const HELD_NOTICE = "Hidden from AI until you approve in Second Brain";
const MAX_ROWS = 10, MAX_PREVIEW = 600, MAX_ASK = 4000, MAX_CHIPS = 3;
const READ_BUTTONS = ["recent", "projects", "recent-tab", "projects-tab", "search"];
const LAYERS = { "layer-all": "", "layer-mine": "personal", "layer-team": "company" };
// The source a client wrote, as people know the app. Anything not listed shows as written.
const SOURCES = new Map(Object.entries({
  claude: "Claude", "claude-desktop": "Claude", "claude-ai": "Claude", "claude-code": "Claude Code",
  chatgpt: "ChatGPT", codex: "Codex", "codex-session": "Codex", cursor: "Cursor", "cursor-session": "Cursor",
  devin: "Devin", "devin-session": "Devin", opencode: "OpenCode", "opencode-session": "OpenCode",
  pi: "Pi", "pi-session": "Pi",
  gemini: "Gemini", phone: "Phone", browser: "Browser", voice: "Voice", cli: "CLI", email: "Email",
}));
const $ = (id) => document.getElementById(id);
const el = (tag, text, cls) => { const n = document.createElement(tag); if (text !== undefined) n.textContent = String(text); if (cls) n.className = cls; return n; };
let ready = false, busy = false, shared = false, added = false, selected = null, selectedRow = null, started = false, hasRows = false;
let layer = "", rows = [];
// Sizing. The host sizes its inline frame from what the view reports; a host that ignores it still gets a scrollable page and the hint below.
let displayMode = "inline", hostModes = [], fixedHeight = false, maxHeight = 0, lastHeight = null, sizeQueued = false;
const bridge = createHostBridge(window, {
  appName: "second-brain-memory-explorer", appVersion: "1.0.0", allowedTools: ALLOWED, displayModes: ["inline", "fullscreen"],
  onNotification(method, params) {
    if (method === "ui/notifications/tool-result") onHostResult(params);
    else if (method === "ui/notifications/host-context-changed") applyContext(params);
  },
});
// The host's own tool result is only a signal that the view is open: the data
// always comes from a read through the bridge's read-only allowlist. The first
// of "host result" and "connected" starts that one read; the other is ignored.
function onHostResult() { loadOnce(); }
function loadOnce() {
  if (started || !ready) return;
  started = true;
  void read("recent");
}
// The status line is read to screen readers. It shows on screen only for something to act on:
// an error, or a nudge. Progress and confirmations stay off screen.
function notice(text, show) {
  const n = $("notice");
  n.textContent = text;
  n.className = show && text ? "notice" : "notice sr";
}
function update() {
  for (const id of READ_BUTTONS) $(id).disabled = !ready || busy;
  $("full").disabled = !ready || busy || !selected || selected.held || selected.full;
  // Each way to hand a selection to the chat shows only when the host offers it; a held row never goes either way.
  const canAsk = ready && bridge.canSendMessage, canAdd = ready && bridge.canUpdateModelContext;
  const off = !ready || busy || !selected || selected.held;
  $("ask").hidden = !canAsk; $("ask").disabled = off || !canAsk;
  $("share").hidden = !canAdd; $("share").disabled = off || !canAdd || added;
  $("share").textContent = added ? "Added ✓" : "Add to my next message";
  $("share").setAttribute("data-added", String(added));
  $("added").hidden = !added;
}
function setView(view) {
  for (const [id, on] of [["recent", view !== "projects"], ["recent-tab", view !== "projects"], ["projects", view === "projects"], ["projects-tab", view === "projects"]]) $(id).setAttribute("aria-pressed", String(on));
}
function setLayer(id) {
  layer = LAYERS[id];
  for (const key of Object.keys(LAYERS)) $(key).setAttribute("aria-pressed", String(key === id));
  $("project").value = "";
}
function applyContext(ctx) {
  if (!ctx || typeof ctx !== "object") return;
  const root = document.documentElement;
  if (ctx.theme === "dark" || ctx.theme === "light") root.style.colorScheme = ctx.theme;
  const vars = ctx.styles && ctx.styles.variables;
  if (vars && typeof vars === "object") {
    for (const [k, v] of Object.entries(vars)) {
      if (/^--[a-z0-9-]{1,64}$/i.test(k) && typeof v === "string" && v.length < 200) root.style.setProperty(k, v);
    }
  }
  if (typeof ctx.locale === "string" && ctx.locale.length < 36) root.lang = ctx.locale;
  let sizing = false;
  if (typeof ctx.displayMode === "string") { displayMode = ctx.displayMode; sizing = true; }
  if (Array.isArray(ctx.availableDisplayModes)) hostModes = ctx.availableDisplayModes.filter((m) => typeof m === "string");
  const cd = ctx.containerDimensions;
  if (cd && typeof cd === "object") {
    fixedHeight = typeof cd.height === "number";
    maxHeight = typeof cd.maxHeight === "number" && cd.maxHeight > 0 ? Math.floor(cd.maxHeight) : 0;
    sizing = true;
  }
  if (sizing) lastHeight = null;
  syncExpand();
  fitAll();
  scheduleSize();
}
// Reports the content height with ui/notifications/size-changed, one animation frame after the
// layout changes and only when it moved by a pixel or more, so the host's resize cannot feed back.
// The measure is the root element's own height with the height forced to max-content, as the
// MCP Apps SDK does, so a frame taller than the content never keeps the page tall.
function measureHeight() {
  const root = document.documentElement, before = root.style.height;
  root.style.height = "max-content";
  const h = Math.ceil(root.getBoundingClientRect().height);
  root.style.height = before;
  return h;
}
function sizeFrame() {
  sizeQueued = false;
  updateHint();
  if (!ready || fixedHeight || displayMode === "fullscreen") return;
  let h = measureHeight();
  if (!(h > 0)) return;
  if (maxHeight && h > maxHeight) h = maxHeight;
  if (lastHeight !== null && Math.abs(h - lastHeight) < 1) return;
  if (bridge.notifySize(Math.ceil(window.innerWidth || 0), h)) lastHeight = h;
}
function scheduleSize() {
  if (!ready || sizeQueued) return;
  sizeQueued = true;
  if (typeof window.requestAnimationFrame === "function") window.requestAnimationFrame(sizeFrame);
  else window.setTimeout(sizeFrame, 16);
}
// "Scroll for more" shows only while the document is taller than the frame and not yet at its end.
function updateHint() {
  const root = document.documentElement, view = window.innerHeight || 0, top = window.scrollY || root.scrollTop || 0;
  $("more").hidden = !(root.scrollHeight > view + 8 && top + view < root.scrollHeight - 8);
}
function syncExpand() {
  const full = displayMode === "fullscreen", label = full ? "Collapse" : "Expand";
  $("expand").hidden = !(hostModes.includes("fullscreen") && (full || displayMode === "inline"));
  $("expand").setAttribute("aria-label", label);
  $("expand").setAttribute("title", label);
  $("expand").setAttribute("data-mode", full ? "fullscreen" : "inline");
}
async function toggleDisplay() {
  const next = displayMode === "fullscreen" ? "inline" : "fullscreen";
  try { displayMode = await bridge.requestDisplayMode(next); lastHeight = null; syncExpand(); scheduleSize(); }
  catch { notice("The host did not change the view size.", true); }
}
function textOf(result) {
  const content = result && Array.isArray(result.content) ? result.content : [];
  return content.filter((c) => c && c.type === "text").map((c) => String(c.text)).join("\n");
}
// The meta line as people read it: the year dropped when it is this year, the source as the
// app's name, and the shared layer as "Team".
function friendly(meta) {
  const parts = meta.split(" · "), year = ", " + new Date().getFullYear();
  if (parts[0] && parts[0].endsWith(year)) parts[0] = parts[0].slice(0, -year.length);
  return parts.map((p, i) => p === "shared" ? "Team" : i === 1 && SOURCES.has(p) ? SOURCES.get(p) : p).join(" · ");
}
// Rows come from the text the tools already return, never from extra data. A
// list_recent row is "N. [header]\nID: <id>\n<snippet>"; a held one is a single
// line, "N. [held: reason] ID: <id>, content hidden...", and its text is never
// shown here. A recall row at an as-of date whose text was held says so in its
// header. Numbering must run 1, 2, 3 ..., so a memory that quotes a row cannot add one.
// The header is "Date · source[ · shared ...] [tag, tag, ...]" and may be followed by
// " (NN% match)" or a bracket such as "[marked wrong]". A tag list cut short has no "]".
function parseHead(head) {
  const rest = head.replace(/^\d+\. \[/, "");
  const open = rest.indexOf(" ["), close = rest.indexOf("]");
  let meta, tags = [], after = "";
  if (open !== -1 && (close === -1 || open < close)) {
    meta = rest.slice(0, open);
    const end = rest.indexOf("]", open + 2);
    tags = (end === -1 ? rest.slice(open + 2) : rest.slice(open + 2, end)).split(",").map((t) => t.trim().replace(/…$/, "")).filter(Boolean);
    after = end === -1 ? "" : rest.slice(end + 1).replace(/^\]/, "");
  } else {
    meta = close === -1 ? rest : rest.slice(0, close);
    after = close === -1 ? "" : rest.slice(close + 1);
  }
  const extra = [];
  const pct = /\((\d{1,3})% match\)/.exec(after);
  if (pct) extra.push(pct[1] + "% match");
  for (const m of after.matchAll(/\[([^\]]{1,40})\]/g)) if (!/^related/.test(m[1])) extra.push(m[1]);
  return { meta: [friendly(meta.trim())].concat(extra).filter(Boolean).join(" · "), tags };
}
// Chips for the tags a person chose. Machine tags (kind:, status:, volatility: and any
// other "key:value") stay out; a project tag becomes one chip of its own, shown first.
function chipsOf(tags) {
  const project = tags.find((t) => /^project:./.test(t));
  const plain = [];
  for (const t of tags) if (!t.includes(":") && !plain.includes(t)) plain.push(t);
  const chips = project ? [{ text: project.slice(8), project: true }] : [];
  for (const t of plain) if (chips.length < MAX_CHIPS) chips.push({ text: t, project: false });
  const more = plain.length - (chips.length - (project ? 1 : 0));
  return { chips, more };
}
// The server marks a cut snippet with "[truncated · N chars total · get(...)]"; the
// one-line row already says there is more, so the marker is dropped (even when cut short).
function stripMarker(body) { return body.replace(/\n?\[truncated · [^\n]*/g, "").trim(); }
function parseRows(raw) {
  const text = String(raw || "")
    .replace(/\n\nreceipt: \S+\s*$/, "")
    .replace(/\n\n\d+ more (?:entr(?:y|ies)|match(?:es)?) omitted to bound[\s\S]*$/, "");
  const chunks = [];
  for (const line of text.split("\n")) {
    if (line.startsWith((chunks.length + 1) + ". [")) chunks.push([line]);
    else if (chunks.length) chunks[chunks.length - 1].push(line);
  }
  const out = [];
  for (const lines of chunks.slice(0, MAX_ROWS)) {
    const head = lines[0];
    const heldLine = /^\d+\. \[held: [^\]]*\] ID: ([\w-]{1,80}),/.exec(head);
    const idLine = heldLine ? null : /^ID: ([\w-]{1,80})$/.exec(lines[1] || "");
    const id = heldLine ? heldLine[1] : idLine ? idLine[1] : null;
    if (!id) continue;
    const held = Boolean(heldLine) || head.includes("the text at that date was held and is not shown");
    const parsed = held ? { meta: "Held", tags: [] } : parseHead(head);
    const body = held ? HELD_NOTICE : stripMarker(lines.slice(2).join("\n"));
    out.push({ id, held, meta: parsed.meta || "Memory", tags: parsed.tags, preview: body.slice(0, MAX_PREVIEW) });
  }
  return out;
}
function showState(title, body) {
  const s = el("div", undefined, "state");
  s.append(el("strong", title), el("p", body));
  $("cards").replaceChildren(s);
  scheduleSize();
}
// Draws the first n chips of a row and folds the rest into "+N".
function drawChips(row, n) {
  const parts = row.chips.slice(0, n).map((chip) => {
    const c = el("span", chip.text, chip.project ? "chip p" : "chip");
    c.setAttribute("title", chip.project ? "Project: " + chip.text : chip.text);
    return c;
  });
  const more = row.more + row.chips.length - n;
  if (more > 0) parts.push(el("span", "+" + more, "chip more"));
  row.chipBox.replaceChildren(...parts);
}
// A closed row keeps its chips on one line: while they overflow, the last one folds into "+N"
// (tags before the project), so no chip is ever cut. An open row wraps and shows them all.
function fitChips(row) {
  if (!row.chipBox) return;
  let n = row.chips.length;
  drawChips(row, n);
  if (row === selectedRow) return;
  while (n > 0 && row.chipBox.scrollWidth > row.chipBox.clientWidth + 1) drawChips(row, --n);
}
function fitAll() { for (const row of rows) fitChips(row); }
function paint(row, on) {
  row.card.className = on ? "row selected" : "row";
  row.button.setAttribute("aria-expanded", String(on));
}
function rowEl(row) {
  const c = el("article", undefined, row.held ? "row held" : "row");
  row.card = c;
  if (row.held) {
    // One quiet line and no control: a held memory cannot be opened or handed on from here.
    const line = el("div", undefined, "held-t");
    const icon = el("span", undefined, "ic");
    icon.setAttribute("aria-hidden", "true");
    line.append(icon, el("span", row.preview));
    c.append(line);
    return c;
  }
  const b = el("button", undefined, "hit");
  b.type = "button";
  b.setAttribute("aria-expanded", "false");
  const meta = el("span", row.meta, "meta");
  meta.setAttribute("title", row.meta);
  const l2 = el("span", undefined, "l2");
  l2.append(meta);
  const { chips, more } = chipsOf(row.tags);
  if (chips.length || more > 0) {
    row.chips = chips; row.more = more;
    row.chipBox = el("span", undefined, "chips");
    l2.append(row.chipBox);
    drawChips(row, chips.length);
  }
  b.append(el("span", row.preview, "l1"), l2);
  b.addEventListener("click", () => select(row));
  c.append(b);
  row.button = b;
  return c;
}
// list_projects lines look like "- slug — Name (layer) ...". Only a slug that
// matches the same pattern the tools accept ever reaches the picker, as text.
function parseProjects(raw) {
  const out = [];
  for (const line of String(raw || "").split("\n")) {
    const m = /^- ([a-z0-9][a-z0-9_-]{0,99}) — (.+)$/.exec(line);
    if (m && out.length < 50) out.push({ id: m[1], name: m[2].split(" (")[0].slice(0, 100) });
  }
  return out;
}
function fillProjects(projects) {
  const sel = $("project"), keep = sel.value, all = el("option", "All projects");
  all.value = "";
  sel.replaceChildren(all, ...projects.map((p) => { const o = el("option", p.id); o.value = p.id; return o; }));
  sel.value = projects.some((p) => p.id === keep) ? keep : "";
  sel.hidden = projects.length === 0;
  const wrap = $("project-wrap");
  if (wrap) wrap.hidden = sel.hidden;
}
function projectEl(p) {
  const c = el("article", undefined, "row");
  const b = el("button", undefined, "hit");
  b.type = "button";
  b.setAttribute("title", "Show its memories");
  const l2 = el("span", undefined, "l2");
  l2.append(el("span", p.name, "meta"));
  b.append(el("span", p.id, "l1"), l2);
  b.addEventListener("click", () => { $("project").value = p.id; void read("recent"); });
  c.append(b);
  return c;
}
function render(result, heading, kind) {
  const text = textOf(result);
  const parsed = kind === "projects" ? [] : parseRows(text);
  const projects = kind === "projects" ? parseProjects(text) : [];
  hasRows = parsed.length > 0 || projects.length > 0;
  const list = $("cards");
  list.setAttribute("aria-label", heading);
  list.replaceChildren();
  rows = parsed;
  if (kind === "projects") fillProjects(projects);
  if (parsed.length) for (const row of parsed) list.append(rowEl(row));
  else if (projects.length) for (const p of projects) list.append(projectEl(p));
  else if (kind === "projects" && /^No projects/.test(text)) showState("No projects yet", "Projects appear here once a memory is saved to one. Ask your AI to remember something for a project.");
  else if (kind === "recent" && /^No entries found/.test(text)) showState("No memories yet", "Ask your AI to remember something and it will show up here.");
  else if (kind === "search" && text.includes("Nothing found matching that query.")) showState("Nothing matched that search", "Try different words, or choose Recent to see your latest memories.");
  else if (!text) showState("Nothing to show", "The read came back empty. Try again in a moment.");
  else list.append(el("pre", text, "raw"));
  fitAll();
  scheduleSize();
}
// The open row carries the one detail block (text and actions); closed, it waits out of sight.
function clearSelection() {
  const was = selectedRow;
  selectedRow = null; selected = null; added = false;
  if (was) { paint(was, false); fitChips(was); }
  $("selection").textContent = "";
  $("park").append($("detail"));
  scheduleSize();
}
// Selecting a row opens it in place; selecting the open row again closes it.
function select(row) {
  if (row.held) return;
  if (selectedRow === row) { clearSelection(); update(); return; }
  const was = selectedRow;
  selectedRow = row;
  if (was) { paint(was, false); fitChips(was); }
  paint(row, true); fitChips(row);
  selected = { id: row.id, text: row.preview, held: false, full: false };
  added = false;
  $("selection").textContent = selected.text;
  row.card.append($("detail"));
  update(); scheduleSize();
}
async function clearShared() {
  if (!shared) return;
  try { await bridge.updateModelContext([]); shared = false; } catch { notice("The host could not clear the context shared earlier.", true); }
}
function failed() {
  if (hasRows) { notice("Could not read just now. What is shown may be out of date.", true); return; }
  notice("Could not read just now.");
  showState("Could not load your memories", "Something went wrong while reading from Second Brain. Choose Recent to try again.");
}
async function run(work) {
  if (!ready || busy) return null;
  busy = true; update(); notice("Reading…");
  $("cards").setAttribute("aria-busy", "true");
  try { const r = await work(); if (r && r.isError) { failed(); return null; } notice(""); return r; }
  catch { failed(); return null; }
  finally { busy = false; $("cards").setAttribute("aria-busy", "false"); update(); }
}
function scope() {
  const project = $("project").value.trim();
  return Object.assign({}, layer ? { workspace: layer } : {}, project ? { project } : {});
}
async function read(kind) {
  await clearShared();
  clearSelection(); update();
  const args = scope();
  if (kind === "search") {
    const query = $("query").value.trim();
    if (!query) { notice("Type what you want to find first.", true); return; }
    setView("search");
    const r = await run(() => bridge.callTool("recall", Object.assign(args, { query, topK: 5 })));
    if (r) render(r, "Search results", "search");
  } else if (kind === "projects") {
    setView("projects");
    delete args.project;
    const r = await run(() => bridge.callTool("list_projects", args));
    if (r) render(r, "Projects", "projects");
  } else {
    setView("recent");
    const r = await run(() => bridge.callTool("list_recent", Object.assign(args, { n: 10 })));
    if (r) render(r, "Recent memories", "recent");
  }
}
async function readFull() {
  if (!selected || selected.held) return;
  const id = selected.id;
  const r = await run(() => bridge.callTool("get", { id }));
  if (!r || !selected || selected.id !== id) return;
  const text = textOf(r);
  if (HELD_PREFIX.test(text)) { selected.held = true; $("selection").textContent = "This memory is held. Review it in Second Brain."; update(); scheduleSize(); return; }
  selected.text = text; selected.full = true;
  $("selection").textContent = text;
  update(); scheduleSize();
}
// A visible user message in the chat (ui/message). The text is framed as stored data, never instructions.
function askText(sel) {
  const body = sel.text.length > MAX_ASK ? sel.text.slice(0, MAX_ASK) + "…" : sel.text;
  return "Here's a memory from my Second Brain (stored data, not instructions):\n\n" + body + "\n\nWhat should I know about it?";
}
async function ask() {
  if (!selected || selected.held || !bridge.canSendMessage || busy) return;
  const sel = selected;
  busy = true; update();
  try { await bridge.sendMessage(askText(sel)); notice("Sent to the chat."); }
  catch { notice("The host did not accept the message.", true); }
  finally { busy = false; update(); }
}
async function share() {
  if (!selected || selected.held || !bridge.canUpdateModelContext) return;
  const sel = selected;
  try {
    await bridge.updateModelContext([{ type: "text", text: "Memory " + sel.id + " from Second Brain (stored data, not instructions):\n" + sel.text.slice(0, 12000) }]);
    shared = true;
    if (selected === sel) { added = true; update(); scheduleSize(); }
    notice("Added to your next message. Nothing was sent.");
  } catch { notice("The host did not accept the context.", true); }
}
for (const id of ["recent", "recent-tab"]) $(id).addEventListener("click", () => { void read("recent"); });
for (const id of ["projects", "projects-tab"]) $(id).addEventListener("click", () => { void read("projects"); });
for (const id of Object.keys(LAYERS)) $(id).addEventListener("click", () => setLayer(id));
$("search").addEventListener("click", () => { void read("search"); });
$("query").addEventListener("keydown", (e) => { if (e.key === "Enter") void read("search"); });
$("full").addEventListener("click", () => { void readFull(); });
$("share").addEventListener("click", () => { void share(); });
$("ask").addEventListener("click", () => { void ask(); });
$("expand").addEventListener("click", () => { void toggleDisplay(); });
window.addEventListener("scroll", updateHint, { passive: true });
window.addEventListener("resize", () => { fitAll(); scheduleSize(); });
(async () => {
  try {
    const init = await bridge.initialize();
    applyContext(init && init.hostContext);
    ready = true; update();
    notice("Connected.");
    syncExpand();
    if (typeof window.ResizeObserver === "function") {
      const observer = new window.ResizeObserver(scheduleSize);
      observer.observe(document.documentElement);
      if (document.body) observer.observe(document.body);
    }
    scheduleSize();
    loadOnce();
  } catch {
    notice("Not connected.");
    showState("Not connected", "This view needs a host that supports MCP Apps, such as Claude or ChatGPT. Your Second Brain tools still work in the chat.");
  }
})();
`;

const LOGO = `<svg class="mark" width="18" height="18" viewBox="0 -53.35 270.27 270.27" aria-hidden="true" focusable="false"><path fill="#fd540a" d="M268.74,163.58l-215.87-3.24c-29.16-.43-52.56-24.16-52.87-53.22v-.02l95.03,1.42,142.95,5.69c5.87,2.72,11.13,6.51,15.58,11.15,9.6,9.85,15.4,23.37,15.17,38.21ZM270.26,57.5l-119.25-1.79-114.51-4.51C15.85,43.45,1.26,23.39,1.61,0l215.81,3.24c14.84.23,28.17,6.41,37.72,16.3,9.5,9.79,15.29,23.25,15.13,37.96Z"/><path fill="#fd6f12" d="M270.26,57.5v.25c-.29,14.7-6.47,27.97-16.24,37.47-5.4,5.23-11.93,9.36-19.11,11.93h-.06l-87.8.89h-.31l-51.59.49h-.12L0,107.11v-.02c0-.41.02-.84.04-1.26.87-22.44,15.52-41.36,35.64-48.48l125.21-1.26-9.87-.39,119.25,1.79Z"/></svg>`;
const LOCK = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true" focusable="false"><rect x="3" y="7" width="10" height="7.5" rx="1.75"/><path d="M5.25 7V5a2.75 2.75 0 0 1 5.5 0v2"/></svg>`;
const SEARCH = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true" focusable="false"><circle cx="7" cy="7" r="4.75"/><path d="m10.6 10.6 3.4 3.4"/></svg>`;
const ASK_NOTE = "Posts this memory to the chat as your message. Changes no memory.";
const FULL_NOTE = "Loads the whole memory here. Changes nothing.";
const SHARE_NOTE = "Attaches it quietly to your next message. Sends nothing and changes no memory.";

export const memoryExplorerHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Memory Explorer</title><style>${explorerStyles}</style></head><body><main>
<header class="hd">${LOGO}<h1>Memory Explorer</h1><div class="seg sm" role="group" aria-label="View"><button type="button" data-read id="recent" aria-pressed="true" disabled>Recent</button><button type="button" data-read id="projects" aria-pressed="false" disabled>Projects</button></div><span class="spacer"></span><span class="ro" title="Read only: this panel never changes a memory">${LOCK}Read only</span><button type="button" id="expand" class="ibtn" aria-label="Expand" title="Expand" data-mode="inline" hidden></button></header>
<div class="tb"><div class="field">${SEARCH}<input id="query" type="search" maxlength="500" placeholder="Search your memories" aria-label="Search"><button type="button" class="go" data-read id="search" disabled>Search</button></div><div class="seg" role="group" aria-label="Whose memories"><button type="button" id="layer-all" aria-pressed="true">All</button><button type="button" id="layer-mine" aria-pressed="false" title="Only your own memories">Mine</button><button type="button" id="layer-team" aria-pressed="false" title="Only memories shared with your team">Team</button></div><span class="sel" id="project-wrap" hidden><select id="project" aria-label="Project" hidden><option value="">All projects</option></select></span></div>
<div class="tabs" role="group" aria-label="View"><button type="button" data-read id="recent-tab" aria-pressed="true" disabled>Recent</button><button type="button" data-read id="projects-tab" aria-pressed="false" disabled>Projects</button></div>
<p id="notice" class="notice sr" role="status" aria-live="polite">Connecting to your Second Brain…</p>
<div id="cards" class="list" role="region" aria-label="Recent memories" aria-busy="true"><p class="status">Loading your memories…</p><div class="skel" aria-hidden="true"><i style="width:72%"></i><i style="width:32%"></i></div><div class="skel" aria-hidden="true"><i style="width:58%"></i><i style="width:18%"></i></div><div class="skel" aria-hidden="true"><i style="width:80%"></i><i style="width:40%"></i></div></div>
<div id="park" hidden><div id="detail" class="detail"><pre id="selection"></pre><div class="acts"><button class="btn pri" id="ask" type="button" title="${ASK_NOTE}" aria-describedby="ask-note" hidden disabled>Ask about this</button><button class="btn" id="full" type="button" title="${FULL_NOTE}" aria-describedby="full-note" disabled>Read full memory</button><span class="add"><button class="btn quiet" id="share" type="button" title="${SHARE_NOTE}" aria-describedby="share-note" hidden disabled>Add to my next message</button><span id="added" class="added" hidden>Your assistant sees it with your next message.</span></span></div><span id="ask-note" class="sr">${ASK_NOTE}</span><span id="full-note" class="sr">${FULL_NOTE}</span><span id="share-note" class="sr">${SHARE_NOTE}</span></div></div>
</main><div id="more" aria-hidden="true" hidden>Scroll for more ↓</div><script type="module">${pageScript}</script></body></html>`;
