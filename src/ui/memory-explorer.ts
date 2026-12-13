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
 *
 * Card previews (result._meta.explorer.cards) are built from the text the tool
 * already shows: the bounded snippet for an ordinary row, and a fixed notice for
 * a held row. A held row's content never reaches a card.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { isHeld } from "../quarantine/tags";
import { snippetOf } from "../recall/snippet";
import type { RecallMatch } from "../recall/types";
import { createHostBridge, EXPLORER_READ_TOOLS } from "./bridge";
import { explorerStyles } from "./styles";

export const MEMORY_EXPLORER_URI = "ui://second-brain/memory-explorer-v1.html";
export const MEMORY_EXPLORER_MIME = "text/html;profile=mcp-app";

/** Set on list_recent. `openai/ui` is an optional extra that other hosts ignore. */
export const memoryExplorerToolMeta = {
  ui: { resourceUri: MEMORY_EXPLORER_URI },
  "openai/ui": { entrypoints: [{ type: "global" }, { type: "thread" }] },
};

export const MAX_CARDS = 10;
export const MAX_CARD_PREVIEW = 600;
export const MAX_CARDS_TOTAL = 6000;
export const HELD_PREVIEW = "Held out of recall. Content hidden from AI tools until released.";

export interface ExplorerCardInput {
  id: string;
  /** Text the tool already shows for this row. Ignored for a held row. */
  preview: string;
  truncated: boolean;
  held: boolean;
  source?: unknown;
  workspace?: unknown;
  createdAt?: unknown;
}

export interface ExplorerCard {
  id: string;
  preview: string;
  truncated: boolean;
  held: boolean;
  source: string | null;
  workspace: "personal" | "company" | "unknown";
  createdAt: number | null;
}

/** Bound and project card data. Rows here were already authorized and scoped by the calling tool. */
export function explorerCards(items: readonly ExplorerCardInput[]): ExplorerCard[] {
  let remaining = MAX_CARDS_TOTAL;
  const cards: ExplorerCard[] = [];
  for (const item of items.slice(0, MAX_CARDS)) {
    const text = item.held ? HELD_PREVIEW : String(item.preview ?? "");
    const room = Math.min(MAX_CARD_PREVIEW, remaining);
    if (room < 100 && text.length > room) break;
    const preview = text.slice(0, room);
    remaining -= preview.length;
    cards.push({
      id: String(item.id),
      preview,
      truncated: !item.held && (item.truncated || text.length > preview.length),
      held: item.held,
      // The text output names no source or date for a held row, so neither does its card.
      source: !item.held && typeof item.source === "string" ? item.source.slice(0, 80) : null,
      workspace: item.workspace === "company" ? "company" : item.workspace === "personal" ? "personal" : "unknown",
      createdAt: !item.held && typeof item.createdAt === "number" && Number.isFinite(item.createdAt) ? item.createdAt : null,
    });
  }
  return cards;
}

/**
 * Cards for recall results. recall already drops held rows, so the held check
 * here is a second gate: a quarantine tag, or text that was held at an as-of
 * date, masks the preview. Retracted beliefs are context for another result,
 * not answers, so they get no card.
 */
export function recallCards(matches: readonly RecallMatch[], opts: { maxChars: number; queryTokens?: string[] }): ExplorerCard[] {
  const items: ExplorerCardInput[] = [];
  for (const m of matches) {
    if (m.retractedBelief) continue;
    const held = isHeld(m.tags ?? []) || Boolean(m.asOfHeld);
    const s = held ? null : snippetOf(m.content ?? "", opts.maxChars, { queryTokens: opts.queryTokens });
    items.push({
      id: m.id,
      preview: s ? s.text : "",
      truncated: s ? s.truncated : false,
      held,
      source: m.source,
      workspace: m.workspace,
      createdAt: m.createdAt,
    });
    if (items.length >= MAX_CARDS) break;
  }
  return explorerCards(items);
}

export function explorerResultMeta(cards: ExplorerCard[]) {
  return { explorer: { cards } };
}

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
const $ = (id) => document.getElementById(id);
const el = (tag, text, cls) => { const n = document.createElement(tag); if (text !== undefined) n.textContent = String(text); if (cls) n.className = cls; return n; };
let ready = false, busy = false, shared = false, selected = null, gotResult = false;
const bridge = createHostBridge(window, {
  appName: "second-brain-memory-explorer", appVersion: "1.0.0", allowedTools: ALLOWED,
  onNotification(method, params) {
    if (method === "ui/notifications/tool-result") onHostResult(params);
    else if (method === "ui/notifications/host-context-changed") applyContext(params);
  },
});
// The host's own tool result. Without cards (a host or server that sends none),
// the view fetches the same list itself through the bridge's read-only allowlist.
function hasCards(result) {
  const cards = result && result._meta && result._meta.explorer && result._meta.explorer.cards;
  return Array.isArray(cards) && cards.length > 0;
}
function onHostResult(result) {
  gotResult = true;
  if (busy) return;
  if (hasCards(result)) render(result, "Recent memories");
  else void read("recent");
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
}
function textOf(result) {
  const content = result && Array.isArray(result.content) ? result.content : [];
  return content.filter((c) => c && c.type === "text").map((c) => String(c.text)).join("\n");
}
function cardEl(card) {
  const c = el("article", undefined, card.held ? "card held" : "card");
  const date = typeof card.createdAt === "number" ? new Date(card.createdAt) : null;
  const layer = card.workspace === "company" ? "Company" : card.workspace === "personal" ? "Personal" : "Memory";
  const parts = [layer];
  if (date && Number.isFinite(date.valueOf())) parts.push(date.toLocaleDateString());
  if (typeof card.source === "string") parts.push(card.source);
  c.append(el("div", parts.join(" · "), "eyebrow"));
  c.append(el("p", typeof card.preview === "string" ? card.preview : ""));
  if (card.truncated) c.append(el("div", "Preview shortened", "muted"));
  const b = el("button", card.held ? "Held: review it in Second Brain" : "Inspect");
  b.disabled = Boolean(card.held);
  b.addEventListener("click", () => select(card));
  c.append(b);
  return c;
}
function render(result, heading) {
  const text = textOf(result);
  const cards = result && result._meta && result._meta.explorer && result._meta.explorer.cards;
  $("heading").textContent = heading;
  $("source").textContent = text || "No text returned.";
  const list = $("cards");
  list.replaceChildren();
  if (Array.isArray(cards) && cards.length) for (const card of cards.slice(0, 10)) list.append(cardEl(card));
  else list.append(el("pre", text || "Nothing to show."));
}
function select(card) {
  selected = { id: String(card.id), text: String(card.preview || ""), held: Boolean(card.held), full: false };
  $("selection").textContent = selected.text;
  update();
}
async function clearShared() {
  if (!shared) return;
  try { await bridge.updateModelContext([]); shared = false; } catch { notice("The host could not clear the context shared earlier."); }
}
async function run(work) {
  if (!ready || busy) return null;
  busy = true; update(); notice("Reading…");
  try { const r = await work(); notice(r && r.isError ? "The read failed." : "Done. Nothing was changed."); return r && r.isError ? null : r; }
  catch { notice("The read failed. Results shown may be out of date."); return null; }
  finally { busy = false; update(); }
}
function scope() {
  const workspace = $("workspace").value, project = $("project").value.trim();
  return Object.assign({}, workspace ? { workspace } : {}, project ? { project } : {});
}
async function read(kind) {
  await clearShared();
  selected = null; $("selection").textContent = "Choose a result to inspect it."; update();
  const args = scope();
  if (kind === "search") {
    const query = $("query").value.trim();
    if (!query) { notice("Type what you want to find first."); return; }
    const r = await run(() => bridge.callTool("recall", Object.assign(args, { query, topK: 5 })));
    if (r) render(r, "Search results");
  } else if (kind === "projects") {
    delete args.project;
    const r = await run(() => bridge.callTool("list_projects", args));
    if (r) render(r, "Projects");
  } else {
    const r = await run(() => bridge.callTool("list_recent", Object.assign(args, { n: 10 })));
    if (r) render(r, "Recent memories");
  }
}
async function readFull() {
  if (!selected || selected.held) return;
  const id = selected.id;
  const r = await run(() => bridge.callTool("get", { id }));
  if (!r || !selected || selected.id !== id) return;
  const text = textOf(r);
  if (HELD_PREFIX.test(text)) { selected.held = true; $("selection").textContent = "This memory is held. Review it in Second Brain."; update(); return; }
  selected.text = text; selected.full = true;
  $("selection").textContent = text;
  update();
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
$("full").addEventListener("click", () => { void readFull(); });
$("share").addEventListener("click", () => { void share(); });
(async () => {
  try {
    const init = await bridge.initialize();
    applyContext(init && init.hostContext);
    ready = true; update();
    notice("Connected. Results from the chat appear here, or choose a read.");
    // A host that sends no tool result (or none with cards) still gets the recent list.
    window.setTimeout(() => { if (!gotResult && !busy) void read("recent"); }, 1500);
  } catch {
    notice("Open this view in a host that supports MCP Apps. The tools work without it.");
  }
})();
`;

export const memoryExplorerHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Memory Explorer</title><style>${explorerStyles}</style></head><body><main>
<header><div><div class="eyebrow">Second Brain</div><h1>Memory Explorer</h1><p class="muted">Browse recent memories, search, and choose what to bring into the chat.</p></div><span class="badge">Read only</span></header>
<div class="toolbar"><select id="workspace" aria-label="Layer"><option value="">All layers</option><option value="personal">Personal</option><option value="company">Company</option></select><input id="project" maxlength="100" placeholder="Project slug (optional)" aria-label="Project slug"><input id="query" type="search" maxlength="500" placeholder="What do you want to find?" aria-label="Search"><button data-read id="search" disabled>Search</button><button data-read id="recent" disabled>Recent</button><button data-read id="projects" disabled>Projects</button></div>
<p id="notice" class="notice" role="status" aria-live="polite">Connecting…</p>
<div class="grid"><section class="panel"><h2 id="heading">Results</h2><div id="cards" class="cards"></div><details><summary class="muted">Full tool reply</summary><pre id="source">Nothing read yet.</pre></details></section>
<aside class="panel"><h2>Selected memory</h2><pre id="selection">Choose a result to inspect it.</pre><button id="full" disabled>Read full memory</button><button id="share" disabled>Use selected context in chat</button><p class="muted">This adds the selection to the context of your next message. It sends nothing and changes no memory.</p></aside></div>
</main><script type="module">${pageScript}</script></body></html>`;
