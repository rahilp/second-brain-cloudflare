import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");
const SRC = readFileSync(resolve(ROOT, "public/js/kanban.js"), "utf8");

function load(stored: string | null) {
  const store = new Map<string, string>();
  if (stored !== null) store.set("sb_kanban_enabled", stored);
  const ctx: any = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    },
    document: { getElementById: () => null },
  };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  return ctx;
}

describe("Kanban enabled default", () => {
  it("ships enabled so the board is visible unless someone turns it off", () => {
    const ctx = load(null);
    expect(vm.runInContext("KANBAN_ENABLED_DEFAULT", ctx)).toBe(true);
    expect(ctx.isKanbanEnabled()).toBe(true);
  });

  it("reads a stored off value", () => {
    expect(load("0").isKanbanEnabled()).toBe(false);
  });

  it("reads a stored on value", () => {
    expect(load("1").isKanbanEnabled()).toBe(true);
  });
});
