/**
 * The Memory Explorer page script, executed (not only compiled) in a vm against
 * a stub document, window and parent.
 *
 * The bundler that builds the Worker (wrangler/esbuild with keepNames) rewrites
 * the embedded bridge's source with `__name(fn, "fn")` calls. The page declares
 * its own `__name` shim for that; the tests inject such calls to prove the shim
 * is what keeps the script running.
 */
import vm from "node:vm";
import { describe, it, expect } from "vitest";
import { memoryExplorerHtml } from "../../src/ui/memory-explorer";

const HOST = "https://host.example";
const scriptSource = /<script type="module">([\s\S]*)<\/script>/.exec(memoryExplorerHtml)![1];

class StubEl {
  children: StubEl[] = [];
  handlers: Record<string, ((e: any) => void)[]> = {};
  textContent = "";
  className = "";
  disabled = false;
  value = "";
  lang = "";
  style = { setProperty() {}, colorScheme: "" };
  constructor(readonly tag: string) {}
  append(...nodes: StubEl[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: StubEl[]) { this.children = nodes; }
  addEventListener(type: string, fn: (e: any) => void) { (this.handlers[type] ??= []).push(fn); }
  set innerHTML(_: string) { throw new Error("innerHTML must never be used"); }
}

const IDS = ["notice", "full", "share", "heading", "source", "cards", "selection", "workspace", "project", "query", "recent", "search", "projects"];

function harness(script: string = scriptSource) {
  const els = new Map<string, StubEl>(IDS.map((id) => [id, new StubEl("div")]));
  const posted: { message: any; target: string }[] = [];
  const listeners: ((e: any) => void)[] = [];
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const parent = { postMessage: (message: any, target: string) => posted.push({ message, target }) };
  const document = {
    getElementById: (id: string) => els.get(id),
    createElement: (tag: string) => new StubEl(tag),
    querySelectorAll: () => [] as StubEl[],
    documentElement: new StubEl("html"),
  };
  const window: any = {
    parent,
    addEventListener: (_: string, fn: (e: any) => void) => listeners.push(fn),
    setTimeout: (fn: () => void, ms: number) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimeout: (t: { cleared: boolean }) => { t.cleared = true; },
  };
  const context = vm.createContext({ window, document });
  const run = () => new vm.Script(script).runInContext(context);
  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  const deliver = (data: any, origin = HOST) => listeners.forEach((fn) => fn({ data, origin, source: parent }));
  const reply = (id: number, result: unknown) => deliver({ jsonrpc: "2.0", id, result });
  const fireTimers = (ms: number) => timers.filter((t) => !t.cleared && t.ms === ms).forEach((t) => { t.cleared = true; t.fn(); });
  const toolCalls = () => posted.filter((p) => p.message.method === "tools/call");
  const $ = (id: string) => els.get(id)!;
  return { run, flush, deliver, reply, fireTimers, posted, toolCalls, $ };
}

async function connect(h: ReturnType<typeof harness>) {
  h.run();
  const init = h.posted.find((p) => p.message.method === "ui/initialize")!;
  h.reply(init.message.id, { hostCapabilities: { updateModelContext: {} }, hostContext: { theme: "dark" } });
  await h.flush();
}

const card = (over: Record<string, unknown> = {}) => ({ id: "a", preview: "Planning offsite in Lisbon", truncated: false, held: false, source: "claude", workspace: "personal", createdAt: 1_700_000_000_000, ...over });
const toolResult = (cards?: unknown[], text = "1. [Jun 15] ID: a") => ({
  jsonrpc: "2.0",
  method: "ui/notifications/tool-result",
  params: { content: [{ type: "text", text }], ...(cards ? { _meta: { explorer: { cards } } } : {}) },
});
/** Source as a bundler with keepNames would leave it: __name calls inside the bridge. */
const withKeepNames = scriptSource.replace("let sequence = 0;", 'let sequence = 0; __name(post, "post"); __name(request, "request");');

describe("explorer page script, executed", () => {
  it("sends ui/initialize to '*' first, then renders cards from a tool-result with textContent only", async () => {
    const h = harness();
    await connect(h);
    expect(h.posted[0]).toMatchObject({ target: "*", message: { method: "ui/initialize", params: { protocolVersion: "2026-01-26" } } });
    expect(h.posted[1]).toMatchObject({ target: HOST, message: { method: "ui/notifications/initialized" } });
    expect(h.$("notice").textContent).toMatch(/^Connected/);

    const hostile = "<img src=x onerror=alert(1)>";
    h.deliver(toolResult([card({ preview: hostile }), card({ id: "b", held: true, preview: "Held out of recall.", source: null, createdAt: null })]));
    const cards = h.$("cards").children;
    expect(cards).toHaveLength(2);
    // article > [eyebrow div, p, (button)]: the preview is text, never markup.
    expect(cards[0].children[1]).toMatchObject({ tag: "p", textContent: hostile });
    expect(cards[0].children.at(-1)!.textContent).toBe("Inspect");
    expect(cards[1].className).toBe("card held");
    expect(cards[1].children[0].textContent).not.toContain("Unknown date");
    expect(h.$("heading").textContent).toBe("Recent memories");
  });

  it("runs the bridge when a keepNames bundler left __name calls in it", async () => {
    expect(withKeepNames).not.toBe(scriptSource);
    const h = harness(withKeepNames);
    await connect(h);
    expect(h.posted[0].message.method).toBe("ui/initialize");
    expect(h.$("notice").textContent).toMatch(/^Connected/);
  });

  it("would throw without the __name shim, so the case above does exercise it", () => {
    const noShim = withKeepNames.replace("const __name = (f) => f;", "");
    expect(noShim).not.toBe(withKeepNames);
    expect(() => harness(noShim).run()).toThrow(/__name is not defined/);
  });

  it("fetches list_recent through the bridge when the host's tool result has no cards", async () => {
    const h = harness();
    await connect(h);
    h.deliver(toolResult(undefined, "1. [Jun 15 · claude]\nID: a\nPlanning offsite"));
    await h.flush();
    expect(h.toolCalls()).toHaveLength(1);
    expect(h.toolCalls()[0]).toMatchObject({ target: HOST, message: { params: { name: "list_recent", arguments: { n: 10 } } } });

    h.reply(h.toolCalls()[0].message.id, { content: [{ type: "text", text: "1. ID: a" }], _meta: { explorer: { cards: [card()] } } });
    await h.flush();
    expect(h.$("cards").children).toHaveLength(1);
    expect(h.$("cards").children[0].children[1].textContent).toBe("Planning offsite in Lisbon");
  });

  it("fetches list_recent once if the host sends no tool result at all", async () => {
    const h = harness();
    await connect(h);
    expect(h.toolCalls()).toHaveLength(0);
    h.fireTimers(1500);
    await h.flush();
    expect(h.toolCalls()).toHaveLength(1);
    expect(h.toolCalls()[0].message.params.name).toBe("list_recent");
  });

  it("does not fetch when the host's tool result already carries cards", async () => {
    const h = harness();
    await connect(h);
    h.deliver(toolResult([card()]));
    h.fireTimers(1500);
    await h.flush();
    expect(h.toolCalls()).toHaveLength(0);
    expect(h.$("cards").children).toHaveLength(1);
  });
});
