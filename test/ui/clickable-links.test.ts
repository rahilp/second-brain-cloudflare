import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");
const HTML = readFileSync(resolve(ROOT, "public/index.html"), "utf8");

function makeEl() {
  const listeners: Record<string, Array<(ev: any) => void>> = {};
  const el: any = {
    hidden: false,
    checked: false,
    innerHTML: "",
    textContent: "",
    style: {} as Record<string, string>,
    classList: {
      _s: new Set<string>(),
      add(c: string) { this._s.add(c); },
      remove(c: string) { this._s.delete(c); },
      toggle() {},
      contains(c: string) { return this._s.has(c); },
    },
    querySelector: () => makeEl(),
    querySelectorAll: () => [],
    addEventListener(type: string, fn: (ev: any) => void) {
      (listeners[type] ||= []).push(fn);
    },
    setAttribute() {},
  };
  return el;
}

function load(stored: string | null) {
  const els = new Map<string, any>();
  const store = new Map<string, string>();
  if (stored !== null) store.set("sb_clickable_links", stored);
  const ctx: any = {
    console,
    URL,
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
    },
    document: {
      getElementById: (id: string) => {
        if (!els.has(id)) els.set(id, makeEl());
        return els.get(id);
      },
      querySelectorAll: () => [],
      addEventListener() {},
    },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const rel of ["public/utils.js", "public/js/clickable-links.js"]) {
    vm.runInContext(readFileSync(resolve(ROOT, rel), "utf8"), ctx);
  }
  ctx.__els = els;
  ctx.__store = store;
  return ctx;
}

describe("Clickable links Settings toggle markup", () => {
  it("adds a Clickable links switch to the This app group in Settings", () => {
    expect(HTML).toContain('id="clickable-links-toggle"');
    expect(HTML).toContain('onchange="setClickableLinksEnabled(this.checked)"');
    expect(HTML).toContain('data-i18n="menu.clickableLinks"');
    expect(HTML).toContain('data-i18n="menu.clickableLinksHelp"');
    expect(HTML).toContain('<script src="js/clickable-links.js"></script>');
    const groupAt = HTML.indexOf('data-i18n="menu.groupThisApp"');
    const linksAt = HTML.indexOf('id="clickable-links-toggle"');
    expect(groupAt).toBeGreaterThan(-1);
    expect(linksAt).toBeGreaterThan(groupAt);
    expect(HTML).toMatch(/id="clickable-links-toggle" onchange="setClickableLinksEnabled\(this\.checked\)"/);
  });
});

describe("Clickable links toggle", () => {
  it("starts off, so the switch is unchecked and memory HTML stays escaped plain text", () => {
    const ctx = load(null);
    ctx.applyClickableLinksEnabled();
    expect(ctx.isClickableLinksEnabled()).toBe(false);
    expect(ctx.__els.get("clickable-links-toggle").checked).toBe(false);
    expect(ctx.memoryDisplayHtml("See https://example.com")).toBe("See https://example.com");
  });

  it("turns links on, persists the choice, and fills the detail sheet with anchors", () => {
    const ctx = load(null);
    ctx.setClickableLinksEnabled(true);
    expect(ctx.isClickableLinksEnabled()).toBe(true);
    expect(ctx.__store.get("sb_clickable_links")).toBe("1");
    expect(ctx.__els.get("clickable-links-toggle").checked).toBe(true);
    ctx.fillMemoryViewContent("Open https://example.com/docs");
    expect(ctx.__els.get("view-content-text").innerHTML).toContain('href="https://example.com/docs"');
    expect(ctx.__els.get("view-content-text").innerHTML).toContain('rel="noopener noreferrer"');
  });

  it("turns links back off, persists the choice, and restores plain detail text", () => {
    const ctx = load("1");
    ctx.setClickableLinksEnabled(false);
    expect(ctx.isClickableLinksEnabled()).toBe(false);
    expect(ctx.__store.get("sb_clickable_links")).toBe("0");
    expect(ctx.__els.get("clickable-links-toggle").checked).toBe(false);
    ctx.fillMemoryViewContent("Open https://example.com/docs");
    expect(ctx.__els.get("view-content-text").textContent).toBe("Open https://example.com/docs");
    expect(ctx.__els.get("view-content-text").innerHTML).toBe("");
  });

  it("keeps a stored on value after reload", () => {
    const ctx = load("1");
    ctx.applyClickableLinksEnabled();
    expect(ctx.isClickableLinksEnabled()).toBe(true);
    expect(ctx.__els.get("clickable-links-toggle").checked).toBe(true);
  });

  it("lets a card link click skip opening the memory sheet", () => {
    const ctx = load("1");
    let opened = 0;
    const ev = {
      target: { closest: (sel: string) => (sel === "a" ? {} : null) },
      stopPropagation() { this.stopped = true; },
      stopped: false,
    };
    ctx.memoryCardContentClick(ev, () => { opened += 1; });
    expect(opened).toBe(0);
    expect(ev.stopped).toBe(true);
    ctx.memoryCardContentClick({ target: { closest: () => null } }, () => { opened += 1; });
    expect(opened).toBe(1);
  });
});
