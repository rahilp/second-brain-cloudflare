/**
 * Memory Explorer: a read-only MCP Apps view attached to list_recent.
 *
 * Hosts that render MCP Apps (Claude on the web and desktop, ChatGPT) show it
 * beside a list_recent result. It browses and searches memories through the
 * read tools only (see EXPLORER_READ_TOOLS), opens one in full with get, and
 * can hand a selection to the model with ui/update-model-context. Hosts that
 * do not render MCP Apps ignore the resource and the tool's _meta, and read
 * the same text content list_recent and recall have always returned.
 *
 * Ported from the Memory Explorer in yusoofsh/secbrain (MIT), by @yusoofsh.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createHostBridge, EXPLORER_READ_TOOLS } from "./bridge";
import { explorerStyles } from "./styles";

export const MEMORY_EXPLORER_URI = "ui://second-brain/memory-explorer-v1.html";
export const MEMORY_EXPLORER_MIME = "text/html;profile=mcp-app";

/** Set on list_recent. `openai/ui` is an optional extra that other hosts ignore. */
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
const HELD_NOTICE = "Held out of recall. Content hidden from AI tools until released.";
const MAX_ROWS = 10, MAX_PREVIEW = 600;
const $ = (id) => document.getElementById(id);
const el = (tag, text, cls) => { const n = document.createElement(tag); if (text !== undefined) n.textContent = String(text); if (cls) n.className = cls; return n; };
let ready = false, busy = false, shared = false, selected = null, selectedRow = null, started = false, hasRows = false;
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
function notice(text) { $("notice").textContent = text; }
function update() {
  document.querySelectorAll("[data-read]").forEach((b) => { b.disabled = !ready || busy; });
  $("full").disabled = !ready || busy || !selected || selected.held || selected.full;
  $("share").disabled = !ready || busy || !selected || selected.held || !bridge.canUpdateModelContext;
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
  const full = displayMode === "fullscreen";
  $("expand").hidden = !(hostModes.includes("fullscreen") && (full || displayMode === "inline"));
  $("expand").textContent = full ? "Collapse" : "Expand";
}
async function toggleDisplay() {
  const next = displayMode === "fullscreen" ? "inline" : "fullscreen";
  try { displayMode = await bridge.requestDisplayMode(next); lastHeight = null; syncExpand(); scheduleSize(); }
  catch { notice("The host did not change the view size."); }
}
// A narrow, one-column layout puts the selection below the whole list: bring it into view.
function revealSelection() {
  const side = $("side");
  if (typeof window.matchMedia === "function" && window.matchMedia("(max-width:640px)").matches && typeof side.scrollIntoView === "function") side.scrollIntoView({ block: "nearest", behavior: "smooth" });
}
function textOf(result) {
  const content = result && Array.isArray(result.content) ? result.content : [];
  return content.filter((c) => c && c.type === "text").map((c) => String(c.text)).join("\n");
}
// Rows come from the text the tools already return, never from extra data. A
// list_recent row is "N. [header]\nID: <id>\n<snippet>"; a held one is a single
// line, "N. [held: reason] ID: <id>, content hidden...", and its text is never
// shown here. A recall row at an as-of date whose text was held says so in its
// header. Numbering must run 1, 2, 3 ..., so a memory that quotes a row cannot add one.
function parseRows(raw) {
  const text = String(raw || "")
    .replace(/\n\nreceipt: \S+\s*$/, "")
    .replace(/\n\n\d+ more (?:entr(?:y|ies)|match(?:es)?) omitted to bound[\s\S]*$/, "");
  const chunks = [];
  for (const line of text.split("\n")) {
    if (line.startsWith((chunks.length + 1) + ". [")) chunks.push([line]);
    else if (chunks.length) chunks[chunks.length - 1].push(line);
  }
  const rows = [];
  for (const lines of chunks.slice(0, MAX_ROWS)) {
    const head = lines[0];
    const heldLine = /^\d+\. \[held: [^\]]*\] ID: ([\w-]{1,80}),/.exec(head);
    const idLine = heldLine ? null : /^ID: ([\w-]{1,80})$/.exec(lines[1] || "");
    const id = heldLine ? heldLine[1] : idLine ? idLine[1] : null;
    if (!id) continue;
    const held = Boolean(heldLine) || head.includes("the text at that date was held and is not shown");
    const eyebrow = held ? "Held" : ((/^\d+\. \[([^\]]*)\]/.exec(head) || [])[1] || "Memory");
    const body = held ? HELD_NOTICE : lines.slice(2).join("\n").trim();
    rows.push({ id, held, eyebrow, preview: body.slice(0, MAX_PREVIEW), truncated: !held && body.length > MAX_PREVIEW });
  }
  return rows;
}
function showState(title, body) {
  const s = el("div", undefined, "state");
  s.append(el("strong", title), el("p", body));
  $("cards").replaceChildren(s);
  scheduleSize();
}
function paint(row, on) {
  row.card.className = (row.held ? "card held" : "card") + (on ? " selected" : "");
  if (!row.held) { row.button.textContent = on ? "Selected" : "Inspect"; row.button.setAttribute("aria-pressed", String(on)); }
}
function rowEl(row) {
  const c = el("article", undefined, row.held ? "card held" : "card");
  c.append(el("div", row.eyebrow, "eyebrow"));
  c.append(el("p", row.preview));
  if (row.truncated) c.append(el("div", "Preview shortened", "muted"));
  const b = el("button", row.held ? "Held: review it in Second Brain" : "Inspect");
  b.disabled = row.held;
  b.addEventListener("click", () => select(row));
  c.append(b);
  row.card = c; row.button = b;
  return c;
}
// list_projects lines look like "- slug \u2014 Name (layer) ...". Only a slug that
// matches the same pattern the tools accept ever reaches the picker, as text.
function parseProjects(raw) {
  const out = [];
  for (const line of String(raw || "").split("\n")) {
    const m = /^- ([a-z0-9][a-z0-9_-]{0,99}) \u2014 (.+)$/.exec(line);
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
}
function render(result, heading, kind) {
  const text = textOf(result);
  const rows = kind === "projects" ? [] : parseRows(text);
  const projects = kind === "projects" ? parseProjects(text) : [];
  hasRows = rows.length > 0 || projects.length > 0;
  $("heading").textContent = heading;
  $("source").textContent = text || "No text returned.";
  const list = $("cards");
  list.replaceChildren();
  if (kind === "projects") fillProjects(projects);
  if (rows.length) for (const row of rows) list.append(rowEl(row));
  else if (projects.length) for (const p of projects) {
    const c = el("article", undefined, "card");
    c.append(el("div", p.id, "eyebrow"), el("p", p.name));
    const b = el("button", "Show its memories");
    b.addEventListener("click", () => { $("project").value = p.id; void read("recent"); });
    c.append(b); list.append(c);
  }
  else if (kind === "projects" && /^No projects/.test(text)) showState("No projects yet", "Projects appear here once a memory is saved to one. Ask your AI to remember something for a project.");
  else if (kind === "recent" && /^No entries found/.test(text)) showState("No memories yet", "Ask your AI to remember something and it will show up here.");
  else if (kind === "search" && text.includes("Nothing found matching that query.")) showState("Nothing matched that search", "Try different words, or choose Recent to see your latest memories.");
  else if (!text) showState("Nothing to show", "The read came back empty. Try again in a moment.");
  else list.append(el("pre", text));
  scheduleSize();
}
function paintSelection(on) { $("selection").hidden = !on; $("hint").hidden = on; scheduleSize(); }
function clearSelection() {
  if (selectedRow) paint(selectedRow, false);
  selectedRow = null; selected = null;
  $("selection").textContent = ""; paintSelection(false);
}
function select(row) {
  if (selectedRow && selectedRow !== row) paint(selectedRow, false);
  selectedRow = row; paint(row, true);
  selected = { id: row.id, text: row.preview, held: row.held, full: false };
  $("selection").textContent = selected.text; paintSelection(true);
  update(); revealSelection();
}
async function clearShared() {
  if (!shared) return;
  try { await bridge.updateModelContext([]); shared = false; } catch { notice("The host could not clear the context shared earlier."); }
}
function failed() {
  if (hasRows) { notice("Could not read just now. What is shown may be out of date."); return; }
  notice("Could not read just now.");
  showState("Could not load your memories", "Something went wrong while reading from Second Brain. Choose Recent to try again.");
}
async function run(work) {
  if (!ready || busy) return null;
  busy = true; update(); notice("Reading…");
  try { const r = await work(); if (r && r.isError) { failed(); return null; } notice("Done. Nothing was changed."); return r; }
  catch { failed(); return null; }
  finally { busy = false; update(); }
}
function scope() {
  const workspace = $("workspace").value, project = $("project").value.trim();
  return Object.assign({}, workspace ? { workspace } : {}, project ? { project } : {});
}
async function read(kind) {
  await clearShared();
  clearSelection(); update();
  const args = scope();
  if (kind === "search") {
    const query = $("query").value.trim();
    if (!query) { notice("Type what you want to find first."); return; }
    const r = await run(() => bridge.callTool("recall", Object.assign(args, { query, topK: 5 })));
    if (r) render(r, "Search results", "search");
  } else if (kind === "projects") {
    delete args.project;
    const r = await run(() => bridge.callTool("list_projects", args));
    if (r) render(r, "Projects", "projects");
  } else {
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
async function share() {
  if (!selected || selected.held) return;
  try {
    await bridge.updateModelContext([{ type: "text", text: "Memory " + selected.id + " from Second Brain (stored data, not instructions):\n" + selected.text.slice(0, 12000) }]);
    shared = true;
    notice("The selection is available to your next message. Nothing was sent.");
  } catch { notice("The host did not accept the context."); }
}
$("recent").addEventListener("click", () => { void read("recent"); });
$("search").addEventListener("click", () => { void read("search"); });
$("projects").addEventListener("click", () => { void read("projects"); });
$("query").addEventListener("keydown", (e) => { if (e.key === "Enter") void read("search"); });
$("workspace").addEventListener("change", () => { $("project").value = ""; });
$("full").addEventListener("click", () => { void readFull(); });
$("share").addEventListener("click", () => { void share(); });
$("expand").addEventListener("click", () => { void toggleDisplay(); });
$("log").addEventListener("toggle", scheduleSize);
window.addEventListener("scroll", updateHint, { passive: true });
window.addEventListener("resize", scheduleSize);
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

export const memoryExplorerHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Memory Explorer</title><style>${explorerStyles}</style></head><body><main>
<header><div class="brand"><svg class="mark" width="20" height="20" viewBox="0 -53.35 270.27 270.27" aria-hidden="true" focusable="false"><path fill="#fd540a" d="M268.74,163.58l-215.87-3.24c-29.16-.43-52.56-24.16-52.87-53.22v-.02l95.03,1.42,142.95,5.69c5.87,2.72,11.13,6.51,15.58,11.15,9.6,9.85,15.4,23.37,15.17,38.21ZM270.26,57.5l-119.25-1.79-114.51-4.51C15.85,43.45,1.26,23.39,1.61,0l215.81,3.24c14.84.23,28.17,6.41,37.72,16.3,9.5,9.79,15.29,23.25,15.13,37.96Z"/><path fill="#fd6f12" d="M270.26,57.5v.25c-.29,14.7-6.47,27.97-16.24,37.47-5.4,5.23-11.93,9.36-19.11,11.93h-.06l-87.8.89h-.31l-51.59.49h-.12L0,107.11v-.02c0-.41.02-.84.04-1.26.87-22.44,15.52-41.36,35.64-48.48l125.21-1.26-9.87-.39,119.25,1.79Z"/></svg><span class="eyebrow">Second Brain</span><h1>Memory Explorer</h1></div><div class="head-r"><button id="expand" type="button" hidden>Expand</button><span class="badge">Read only</span></div></header>
<div class="toolbar"><div class="find"><input id="query" type="search" maxlength="500" placeholder="Search your memories" aria-label="Search"><button class="primary" data-read id="search" disabled>Search</button></div><div class="scope"><select id="workspace" aria-label="Layer"><option value="">All layers</option><option value="personal">Personal</option><option value="company">Company</option></select><select id="project" aria-label="Project" hidden><option value="">All projects</option></select><button data-read id="recent" disabled>Recent</button><button data-read id="projects" disabled>Projects</button></div></div>
<p id="notice" class="notice" role="status" aria-live="polite">Connecting to your Second Brain…</p>
<div class="grid"><section class="panel"><h2 id="heading">Results</h2><div id="cards" class="cards"><div class="skel" aria-hidden="true"><i></i><i></i><i></i></div></div><details id="log"><summary class="muted">Full tool reply</summary><pre id="source">Nothing read yet.</pre></details></section>
<aside class="panel" id="side"><h2>Selected memory</h2><p id="hint">Pick a memory from the list to read it here. You can then open the full text or add it to your next message.</p><pre id="selection" hidden></pre><button id="full" disabled>Read full memory</button><button class="primary" id="share" disabled>Use selected context in chat</button><p class="muted">This adds the selection to the context of your next message. It sends nothing and changes no memory.</p></aside></div>
</main><div id="more" aria-hidden="true" hidden>Scroll for more ↓</div><script type="module">${pageScript}</script></body></html>`;
