import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");
const SRC = readFileSync(resolve(ROOT, "public/js/clickable-links.js"), "utf8");
const UTILS = readFileSync(resolve(ROOT, "public/utils.js"), "utf8");

function load(stored: string | null = null) {
  const store = new Map<string, string>();
  if (stored !== null) store.set("sb_clickable_links", stored);
  const ctx: any = {
    URL,
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    },
    document: { getElementById: () => null, querySelectorAll: () => [] },
  };
  vm.createContext(ctx);
  vm.runInContext(UTILS, ctx);
  vm.runInContext(SRC, ctx);
  ctx.__store = store;
  return ctx;
}

describe("Clickable links default", () => {
  it("ships off so memory text stays plain unless someone turns links on", () => {
    const ctx = load(null);
    expect(vm.runInContext("CLICKABLE_LINKS_DEFAULT", ctx)).toBe(false);
    expect(ctx.isClickableLinksEnabled()).toBe(false);
  });

  it("reads a stored on value", () => {
    expect(load("1").isClickableLinksEnabled()).toBe(true);
  });

  it("reads a stored off value", () => {
    expect(load("0").isClickableLinksEnabled()).toBe(false);
  });
});

describe("URL linkifier", () => {
  it("turns http and https addresses into anchors that open in a new tab", () => {
    const ctx = load();
    const html = ctx.linkifyHttpUrls("See https://example.com/docs and http://example.org/a");
    expect(html).toContain(
      '<a class="memory-link" href="https://example.com/docs" target="_blank" rel="noopener noreferrer">https://example.com/docs</a>',
    );
    expect(html).toContain(
      '<a class="memory-link" href="http://example.org/a" target="_blank" rel="noopener noreferrer">http://example.org/a</a>',
    );
  });

  it("leaves trailing sentence punctuation and wrapping parentheses out of the href", () => {
    const ctx = load();
    expect(ctx.linkifyHttpUrls("(https://github.com/owner/repo/pull/1).")).toBe(
      '(<a class="memory-link" href="https://github.com/owner/repo/pull/1" target="_blank" rel="noopener noreferrer">https://github.com/owner/repo/pull/1</a>).',
    );
    expect(ctx.trimUrlCandidate("https://example.com/path,")).toBe("https://example.com/path");
    expect(ctx.trimUrlCandidate("https://example.com/path;")).toBe("https://example.com/path");
  });

  it("keeps balanced parentheses that belong to the URL", () => {
    const ctx = load();
    const html = ctx.linkifyHttpUrls("See https://en.wikipedia.org/wiki/Rust_(programming_language).");
    expect(html).toContain('href="https://en.wikipedia.org/wiki/Rust_(programming_language)"');
    expect(html).toContain(">https://en.wikipedia.org/wiki/Rust_(programming_language)</a>.");
  });

  it("escapes markup and ignores javascript and data URLs", () => {
    const ctx = load();
    const script = ctx.linkifyHttpUrls('<script>alert(1)</script> https://example.com');
    expect(script).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(script).not.toContain("<script>");
    expect(ctx.linkifyHttpUrls("javascript:alert(1)")).toBe("javascript:alert(1)");
    expect(ctx.linkifyHttpUrls("data:text/html,hi")).toBe("data:text/html,hi");
    expect(ctx.isSafeHttpUrl("javascript:alert(1)")).toBe(false);
    expect(ctx.isSafeHttpUrl("data:text/html,hi")).toBe(false);
    const quoted = ctx.linkifyHttpUrls('https://example.com/"onclick="alert(1)');
    expect(quoted).toContain('href="https://example.com/"');
    expect(quoted).toContain("&quot;onclick=&quot;alert(1)");
    expect(quoted).not.toContain('onclick="alert(1)"');
  });

  it("linkifies every URL in multiline text and leaves the surrounding lines escaped", () => {
    const ctx = load();
    const html = ctx.linkifyHttpUrls("First https://a.example/one\nThen https://b.example/two\nDone <b>x</b>");
    expect(html).toContain('href="https://a.example/one"');
    expect(html).toContain('href="https://b.example/two"');
    expect(html).toContain("\nThen ");
    expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
  });

  it("returns escaped plain text from memoryDisplayHtml while the setting is off", () => {
    const ctx = load(null);
    expect(ctx.memoryDisplayHtml('See https://example.com and <em>x</em>')).toBe(
      "See https://example.com and &lt;em&gt;x&lt;/em&gt;",
    );
  });
});

describe("Card link row", () => {
  it("lists each safe URL once, without trailing punctuation", () => {
    const ctx = load("1");
    const urls = ctx.memoryUrls("See https://a.test/x, (https://b.test/y) and https://a.test/x. Not javascript:alert(1)");
    expect([...urls]).toEqual(["https://a.test/x", "https://b.test/y"]);
  });
});
