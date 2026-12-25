import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");
const HTML = readFileSync(resolve(ROOT, "public/index.html"), "utf8");

function load(stored: string | null) {
  const els = new Map<string, any>();
  const makeEl = () => ({
    hidden: false,
    value: "",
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
    setAttribute() {},
  });
  const rendered: unknown[][] = [];
  const store = new Map<string, string>();
  if (stored !== null) store.set("sb_kanban_enabled", stored);
  const ctx: any = {
    console,
    currentTab: "memories",
    memoryView: "list",
    selectedTag: "",
    selectedTimeRange: "",
    selectedTaskVisibility: "all",
    STANDING_FILTER_VALUE: "standing:active",
    allEntries: [],
    WORKER_URL: "https://example.test",
    AUTH_TOKEN: "t",
    renderRecent: (entries: unknown[]) => rendered.push(entries),
    loadStandingFilter: () => {},
    loadGraph: () => {},
    loadRecent: () => {},
    loadKanbanBoard: () => {},
    exitSelectMode: () => {},
    refreshIfStale: () => {},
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
  for (const rel of ["public/utils.js", "public/js/state.js", "public/js/kanban.js", "public/js/nav.js"]) {
    vm.runInContext(readFileSync(resolve(ROOT, rel), "utf8"), ctx);
  }
  vm.runInContext('currentTab = "memories"', ctx);
  ctx.__els = els;
  ctx.__rendered = rendered;
  ctx.__store = store;
  return ctx;
}

const rows = [
  { id: "note", tags: '["work"]', created_at: Date.now() },
  { id: "open", tags: '["task"]', created_at: Date.now() },
  { id: "done", tags: '["task","task:done"]', created_at: Date.now() },
];

describe("Kanban Settings toggle markup", () => {
  it("adds a Kanban board switch in Settings", () => {
    expect(HTML).toContain('id="kanban-enabled-toggle"');
    expect(HTML).toContain('onchange="setKanbanEnabled(this.checked)"');
    expect(HTML).toContain('data-i18n="menu.kanbanBoard"');
  });
});

describe("Kanban enabled", () => {
  it("keeps the Kanban tabs visible and leaves Memories unfiltered by default", () => {
    const ctx = load(null);
    ctx.applyKanbanEnabled();
    expect(ctx.isKanbanEnabled()).toBe(true);
    expect(ctx.__els.get("sb-tab-kanban").style.display).toBe("");
    expect(ctx.__els.get("tab-kanban").style.display).toBe("");
    expect(ctx.__els.get("task-visibility-recent").hidden).toBe(false);
    vm.runInContext(`allEntries = ${JSON.stringify(rows)}`, ctx);
    ctx.applyRecentFilters();
    expect(ctx.__rendered.at(-1).map((e: { id: string }) => e.id)).toEqual(["note", "open", "done"]);
  });
});

describe("Kanban disabled", () => {
  it("hides the Kanban tabs and the Memories task selector", () => {
    const ctx = load("0");
    ctx.applyKanbanEnabled();
    expect(ctx.isKanbanEnabled()).toBe(false);
    expect(ctx.__els.get("sb-tab-kanban").style.display).toBe("none");
    expect(ctx.__els.get("tab-kanban").style.display).toBe("none");
    expect(ctx.__els.get("task-visibility-recent").hidden).toBe(true);
  });

  it("keeps the task selector hidden when switching between list and graph", () => {
    const ctx = load("0");
    ctx.applyKanbanEnabled();
    ctx.setMemoryView("graph");
    expect(ctx.__els.get("task-visibility-recent").hidden).toBe(true);
    ctx.setMemoryView("list");
    expect(ctx.__els.get("task-visibility-recent").hidden).toBe(true);
  });

  it("shows every memory, whatever the visibility mode was, matching vanilla Memories", () => {
    const ctx = load("0");
    vm.runInContext(`allEntries = ${JSON.stringify(rows)}; selectedTaskVisibility = "exclude-done"`, ctx);
    ctx.applyRecentFilters();
    expect(ctx.__rendered.at(-1).map((e: { id: string }) => e.id)).toEqual(["note", "open", "done"]);
  });

  it("does not rewrite the task visibility mode when a tag filter is chosen", () => {
    const ctx = load("0");
    vm.runInContext(`allEntries = ${JSON.stringify(rows)}; selectedTaskVisibility = "exclude-done"`, ctx);
    ctx.onTagChange("task:done");
    expect(vm.runInContext("selectedTaskVisibility", ctx)).toBe("exclude-done");
    expect(ctx.__rendered.at(-1).map((e: { id: string }) => e.id)).toEqual(["done"]);
  });

  it("sends a Kanban visit back to Home", () => {
    const ctx = load("0");
    const seen: string[] = [];
    ctx.switchTab = (tab: string) => seen.push(tab);
    vm.runInContext('currentTab = "kanban"', ctx);
    ctx.applyKanbanEnabled();
    expect(seen).toEqual(["home"]);
  });
});
