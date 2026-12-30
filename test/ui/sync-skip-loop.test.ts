/**
 * Sync now drains batches until remaining hits 0. A skip-only batch still made
 * progress (the map advanced), so the loop must keep going.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, it, expect } from "vitest";
import { installI18n } from "./_i18n-harness";

const ROOT = resolve(import.meta.dirname, "../..");

function makeEl() {
  const classes = new Set<string>();
  return {
    disabled: false, innerHTML: "", textContent: "",
    style: {} as Record<string, string>,
    classList: { add: (c: string) => void classes.add(c), remove: (c: string) => void classes.delete(c) },
  };
}

function load() {
  const els = new Map<string, any>();
  const ctx: any = {
    console,
    document: {
      getElementById: (id: string) => {
        if (!els.has(id)) els.set(id, makeEl());
        return els.get(id);
      },
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    setTimeout: () => 0,
    fetch: async () => { throw new Error("fetch not stubbed"); },
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.createContext(ctx);
  installI18n(ctx, "en");
  for (const f of ["public/utils.js", "public/js/state.js", "public/js/integrations.js"]) {
    vm.runInContext(readFileSync(resolve(ROOT, f), "utf8"), ctx);
  }
  vm.runInContext(`WORKER_URL = "https://example.test"; AUTH_TOKEN = "tok"; var TEAM_MODE = false`, ctx);
  ctx.refreshAll = () => {};
  ctx.loadIntegrations = async () => {};
  return ctx;
}

describe("Sync now loop", () => {
  it("continues after a skip-only batch", async () => {
    const ctx = load();
    const calls: string[] = [];
    ctx.fetch = async (url: string) => {
      calls.push(url);
      const n = calls.length;
      const body = n === 1
        ? { ok: true, created: 0, updated: 0, deleted: 0, skipped: 5, remaining: 1 }
        : { ok: true, created: 1, updated: 0, deleted: 0, skipped: 0, remaining: 0 };
      return { ok: true, json: async () => body };
    };
    const btn = makeEl();
    await ctx.syncIntegration("notion", btn);
    expect(calls).toHaveLength(2);
  });
});
