import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");
const HTML = readFileSync(resolve(ROOT, "public/index.html"), "utf8");

function load() {
  const els = new Map<string, any>();
  const makeEl = () => ({
    hidden: false,
    value: "",
    innerHTML: "",
    textContent: "",
    style: {} as Record<string, string>,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {},
  });
  const rendered: unknown[][] = [];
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
    exitSelectMode: () => {},
    refreshIfStale: () => {},
    localStorage: { getItem: () => null, setItem() {} },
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
  vm.runInContext(readFileSync(resolve(ROOT, "public/utils.js"), "utf8"), ctx);
  vm.runInContext(readFileSync(resolve(ROOT, "public/js/state.js"), "utf8"), ctx);
  vm.runInContext(readFileSync(resolve(ROOT, "public/js/nav.js"), "utf8"), ctx);
  vm.runInContext('currentTab = "memories"', ctx);
  ctx.__els = els;
  ctx.__rendered = rendered;
  return ctx;
}

const rows = [
  { id: "note", tags: '["work"]', created_at: Date.now() },
  { id: "open", tags: '["task"]', created_at: Date.now() },
  { id: "done", tags: '["task","task:done"]', created_at: Date.now() },
];

describe("Memories task visibility markup", () => {
  it("adds a three-option selector next to the Memories filters", () => {
    expect(HTML).toContain('id="task-visibility-recent"');
    expect(HTML).toContain('onchange="onTaskVisibilityChange(this.value)"');
    expect(HTML).toContain('value="exclude-done"');
    expect(HTML).toContain('value="exclude-tasks"');
    expect(HTML).toContain('value="all"');
    expect(HTML).toMatch(/<option value="all"[^>]* selected>/);
    expect(HTML).not.toMatch(/<option value="exclude-done"[^>]* selected>/);
  });
});

describe("applyRecentFilters task visibility", () => {
  it("shows every task by default, completed ones included", () => {
    const ctx = load();
    vm.runInContext(`allEntries = ${JSON.stringify(rows)}`, ctx);
    ctx.applyRecentFilters();
    expect(ctx.__rendered.at(-1).map((e: { id: string }) => e.id)).toEqual(["note", "open", "done"]);
  });

  it("hides completed tasks when asked", () => {
    const ctx = load();
    vm.runInContext(`allEntries = ${JSON.stringify(rows)}`, ctx);
    ctx.onTaskVisibilityChange("exclude-done");
    expect(ctx.__rendered.at(-1).map((e: { id: string }) => e.id)).toEqual(["note", "open"]);
  });

  it("hides every task when asked", () => {
    const ctx = load();
    vm.runInContext(`allEntries = ${JSON.stringify(rows)}`, ctx);
    ctx.onTaskVisibilityChange("exclude-tasks");
    expect(ctx.__rendered.at(-1).map((e: { id: string }) => e.id)).toEqual(["note"]);
  });

  it("shows completed tasks in include-all mode", () => {
    const ctx = load();
    vm.runInContext(`allEntries = ${JSON.stringify(rows)}`, ctx);
    ctx.onTaskVisibilityChange("exclude-tasks");
    ctx.onTaskVisibilityChange("all");
    expect(ctx.__rendered.at(-1).map((e: { id: string }) => e.id)).toEqual(["note", "open", "done"]);
  });

  it("switches to include-all when the tag filter asks for task:done", () => {
    const ctx = load();
    vm.runInContext(`allEntries = ${JSON.stringify(rows)}; selectedTaskVisibility = "exclude-done"`, ctx);
    ctx.onTagChange("task:done");
    expect(vm.runInContext("selectedTaskVisibility", ctx)).toBe("all");
    expect(ctx.__els.get("task-visibility-recent").value).toBe("all");
    expect(ctx.__rendered.at(-1).map((e: { id: string }) => e.id)).toEqual(["done"]);
  });

  it("switches to include-all when the tag filter asks for task under exclude-tasks", () => {
    const ctx = load();
    vm.runInContext(`allEntries = ${JSON.stringify(rows)}; selectedTaskVisibility = "exclude-tasks"`, ctx);
    ctx.onTagChange("task");
    expect(vm.runInContext("selectedTaskVisibility", ctx)).toBe("all");
    expect(ctx.__rendered.at(-1).map((e: { id: string }) => e.id)).toEqual(["open", "done"]);
  });
});
