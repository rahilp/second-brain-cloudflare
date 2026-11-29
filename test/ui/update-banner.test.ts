/**
 * The out-of-date banner (public/js/update-banner.js, 4.0.4): compares the
 * Worker's /health version with SB_VERSION on main and shows a line above the
 * board tiles when the brain is behind.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, it, expect, vi } from "vitest";
import { installI18n } from "./_i18n-harness";

const ROOT = resolve(import.meta.dirname, "../..");

function makeEl(id?: string) {
  const classes = new Set<string>();
  return {
    id, hidden: false, innerHTML: "", className: "",
    classList: {
      add: (c: string) => void classes.add(c),
      remove: (c: string) => void classes.delete(c),
      toggle: (c: string, on: boolean) => void (on ? classes.add(c) : classes.delete(c)),
      contains: (c: string) => classes.has(c),
    },
    setAttribute() {},
    parentNode: null as any,
    insertBefore(child: any) { if (child.id) els.set(child.id, child); return child; },
    appendChild(child: any) { if (child.id) els.set(child.id, child); return child; },
  };
}
const els = new Map<string, any>();

function load(opts: { latest?: string | null; seed?: Record<string, string> } = {}) {
  els.clear();
  const store = new Map<string, string>(Object.entries(opts.seed ?? {}));
  const tiles = makeEl("board-tiles");
  tiles.parentNode = makeEl();
  els.set("board-tiles", tiles);
  const fetch = vi.fn(async () => opts.latest === null
    ? new Response("", { status: 503 })
    : new Response(`export const SB_VERSION = "${opts.latest ?? "4.0.4"}";\n`));
  const ctx: any = {
    console, fetch, Response,
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
    },
    document: { getElementById: (id: string) => els.get(id) ?? null, createElement: () => makeEl(), body: makeEl() },
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.createContext(ctx);
  installI18n(ctx, "en");
  for (const f of ["public/utils.js", "public/js/update-banner.js"]) vm.runInContext(readFileSync(resolve(ROOT, f), "utf8"), ctx);
  ctx.__store = store;
  return ctx;
}
const banner = (ctx: any) => ctx.document.getElementById("update-banner");

describe("update banner", () => {
  it("is hidden when the brain is on the latest version", async () => {
    const ctx = load({ latest: "4.0.4" });
    await ctx.renderUpdateBanner({ version: "4.0.4" });
    expect(banner(ctx)?.hidden ?? true).toBe(true);
  });

  it("is hidden when the brain is ahead of main (a dev deploy)", async () => {
    const ctx = load({ latest: "4.0.4" });
    await ctx.renderUpdateBanner({ version: "4.1.0" });
    expect(banner(ctx)?.hidden ?? true).toBe(true);
  });

  it("urges a pre-4.0.4 brain to update, with no dismiss button", async () => {
    const ctx = load({ latest: "4.0.4" });
    await ctx.renderUpdateBanner({ version: "4.0.3" });
    expect(banner(ctx).hidden).toBe(false);
    expect(banner(ctx).classList.contains("update-banner-critical")).toBe(true);
    expect(banner(ctx).innerHTML).toContain("stop working 90 days");
    expect(banner(ctx).innerHTML).toContain("4.0.3");
    expect(banner(ctx).innerHTML).not.toContain("dismissUpdateBanner");
  });

  it("compares numerically, not as strings", async () => {
    const ctx = load({ latest: "4.0.10" });
    await ctx.renderUpdateBanner({ version: "4.0.9" });
    expect(banner(ctx).hidden).toBe(false);
  });

  it("a later gap is dismissible, and stays dismissed for that version only", async () => {
    const ctx = load({ latest: "4.1.0" });
    await ctx.renderUpdateBanner({ version: "4.0.4" });
    expect(banner(ctx).classList.contains("update-banner-critical")).toBe(false);
    expect(banner(ctx).innerHTML).toContain("dismissUpdateBanner('4.1.0')");
    ctx.dismissUpdateBanner("4.1.0");
    await ctx.renderUpdateBanner({ version: "4.0.4" });
    expect(banner(ctx).hidden).toBe(true);

    const next = load({ latest: "4.2.0", seed: { "sb-update-banner-dismissed": "4.1.0" } });
    await next.renderUpdateBanner({ version: "4.0.4" });
    expect(banner(next).hidden).toBe(false);
  });

  it("shows nothing when the latest version can't be fetched", async () => {
    const ctx = load({ latest: null });
    await ctx.renderUpdateBanner({ version: "4.0.3" });
    expect(banner(ctx)).toBeNull();
  });

  it("caches the latest version for 12 hours", async () => {
    const ctx = load({ latest: "4.0.4" });
    await ctx.renderUpdateBanner({ version: "4.0.4" });
    await ctx.renderUpdateBanner({ version: "4.0.4" });
    expect(ctx.fetch).toHaveBeenCalledTimes(1);
  });
});
