import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";

const ROOT = resolve(import.meta.dirname, "../..");
const i18nCtx: any = {
  localStorage: {
    _m: new Map(),
    getItem(k: string) {
      return this._m.get(k) ?? null;
    },
    setItem(k: string, v: string) {
      this._m.set(k, v);
    },
  },
  navigator: { language: "en-US" },
  document: { documentElement: { lang: "en" }, querySelectorAll: () => [] },
};
vm.createContext(i18nCtx);
vm.runInContext(readFileSync(resolve(ROOT, "public/js/i18n.js"), "utf8"), i18nCtx);
i18nCtx.initI18n("en");
(globalThis as any).t = i18nCtx.t;
(globalThis as any).tPlural = i18nCtx.tPlural;
(globalThis as any).formatNumberUI = i18nCtx.formatNumberUI;
(globalThis as any).localeTag = i18nCtx.localeTag;
(globalThis as any).getLocale = i18nCtx.getLocale;

const { parseRecallResult, escHtml, escAttr, toDateStr, vectorizeHealthBanner, vectorizeBannerHtml, syncVectorizeBanner, workspaceFilterChip, syncWorkspaceFilterChip, csvCell, csvDocument, layerChipHtml, providerName } = require("../../public/utils.js");

// Minimal fake document so the banner DOM glue can be tested in the node
// environment without jsdom. appendChild registers the element by id so a later
// getElementById finds it; remove() unregisters it.
function makeFakeDoc() {
  const byId: Record<string, any> = {};
  const doc: any = {
    body: { style: {} as Record<string, string> },
    getElementById: (id: string) => byId[id] || null,
    createElement: () => ({
      id: "",
      style: {} as Record<string, string>,
      innerHTML: "",
      offsetHeight: 24,
      remove() { delete byId[this.id]; },
    }),
  };
  doc.body.appendChild = (el: any) => { byId[el.id] = el; };
  return doc;
}

describe("parseRecallResult", () => {
  it("parses a JSON array of entries", () => {
    const json = JSON.stringify([
      { score: 87, content: "My note content", tags: ["api"], id: "abc-123" },
    ]);
    const results = parseRecallResult(json);
    expect(results).toHaveLength(1);
    expect(results[0].score).toBe(87);
    expect(results[0].id).toBe("abc-123");
    expect(results[0].content).toBe("My note content");
    expect(results[0].tags).toEqual(["api"]);
  });

  it("normalises 0–1 similarity scores to percent", () => {
    const json = JSON.stringify([{ score: 0.87, content: "note", tags: [], id: "x" }]);
    const results = parseRecallResult(json);
    expect(results[0].score).toBe(87);
  });

  it("parses multiple text list blocks", () => {
    const text = [
      "1. [90%] First note (id: id-1)",
      "2. [75%] Second note (id: id-2)",
    ].join("\n");
    const results = parseRecallResult(text);
    expect(results).toHaveLength(2);
    expect(results[0].score).toBe(90);
    expect(results[1].score).toBe(75);
  });

  it("returns empty array for empty string", () => {
    expect(parseRecallResult("")).toEqual([]);
  });

  it("returns empty array for null / undefined", () => {
    expect(parseRecallResult(null)).toEqual([]);
    expect(parseRecallResult(undefined)).toEqual([]);
  });

  it("parses hashtags out of body text", () => {
    const text = `1. [80%] Tagged note #react #typescript (id: t1)`;
    const results = parseRecallResult(text);
    expect(results[0].tags).toEqual(["react", "typescript"]);
    expect(results[0].content).toBe("Tagged note");
  });

  it("returns null id when no (id: …) marker is present", () => {
    const text = `1. [70%] Content without ID`;
    const results = parseRecallResult(text);
    expect(results[0].id).toBeNull();
    expect(results[0].content).toBe("Content without ID");
  });
});

describe("parseRecallResult — direct object input (non-string path)", () => {
  it("accepts a plain JS object with a .results array (skips JSON.parse)", () => {
    const results = parseRecallResult({ results: [{ score: 80, content: "direct object", tags: [], id: "o1" }] });
    expect(results).toHaveLength(1);
    expect(results[0].content).toBe("direct object");
    expect(results[0].score).toBe(80);
  });

  it("parses the GET /recall REST response shape — one entry per result, regardless of content", () => {
    // Contract test: the REST response shape must yield one entry per result,
    // never splitting on list items inside content (the old text-parsing bug).
    // The recall chat flow now maps data.results directly (inline in index.html,
    // not testable here); this pins the shape both depend on.
    const restResponse = {
      ok: true,
      results: [
        { id: "r1", content: "Changelog:\n- item one\n- item two\n1. numbered line", score: 87.3, tags: ["work"], source: "api", created_at: 1717000000000, updated: false },
        { id: "r2", content: "Plain note", score: 64.9, tags: [], source: "claude-desktop", created_at: 1717000001000, updated: true },
      ],
      insight: "Some synthesized insight.",
    };
    const results = parseRecallResult(restResponse);
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ id: "r1", score: 87, tags: ["work"] });
    expect(results[0].content).toContain("- item one");
    expect(results[1]).toMatchObject({ id: "r2", score: 65, content: "Plain note" });
  });
});

describe("parseRecallResult — text block with no score", () => {
  it("defaults score to 0 when no [NN%] marker is present", () => {
    const text = "- A note with no score at all";
    const results = parseRecallResult(text);
    expect(results).toHaveLength(1);
    expect(results[0].score).toBe(0);
    expect(results[0].content).toBe("A note with no score at all");
  });
});

describe("normalizeEntry (via parseRecallResult JSON path)", () => {
  it("parses tags when they are a JSON string", () => {
    const json = JSON.stringify([{ score: 50, content: "note", tags: '["a","b"]', id: "1" }]);
    const results = parseRecallResult(json);
    expect(results[0].tags).toEqual(["a", "b"]);
  });

  it("coerces a plain string tag into a single-element array", () => {
    const json = JSON.stringify([{ score: 50, content: "note", tags: "mytag", id: "1" }]);
    const results = parseRecallResult(json);
    expect(results[0].tags).toEqual(["mytag"]);
  });

  it("uses e.similarity as score fallback when e.score is absent", () => {
    const json = JSON.stringify([{ similarity: 0.72, content: "note", tags: [], id: "1" }]);
    const results = parseRecallResult(json);
    expect(results[0].score).toBe(72);
  });

  it("uses e.text as content fallback when e.content is absent", () => {
    const json = JSON.stringify([{ score: 50, text: "fallback content", tags: [], id: "1" }]);
    const results = parseRecallResult(json);
    expect(results[0].content).toBe("fallback content");
  });

  it("score 0.0 stays 0 (boundary: not in 0–1 range)", () => {
    const json = JSON.stringify([{ score: 0.0, content: "note", tags: [], id: "1" }]);
    const results = parseRecallResult(json);
    expect(results[0].score).toBe(0);
  });

  it("score 1.0 converts to 100 (boundary: exactly 1)", () => {
    const json = JSON.stringify([{ score: 1.0, content: "note", tags: [], id: "1" }]);
    const results = parseRecallResult(json);
    expect(results[0].score).toBe(100);
  });

  it("score defaults to 0 when both score and similarity are absent", () => {
    const json = JSON.stringify([{ content: "note", tags: [], id: "1" }]);
    const results = parseRecallResult(json);
    expect(results[0].score).toBe(0);
  });

  it("coerces a falsy string tag ('') to an empty array", () => {
    const json = JSON.stringify([{ score: 50, content: "note", tags: "", id: "1" }]);
    const results = parseRecallResult(json);
    expect(results[0].tags).toEqual([]);
  });

  it("coerces a non-array non-string tags value (number) to an empty array", () => {
    const json = JSON.stringify([{ score: 50, content: "note", tags: 42, id: "1" }]);
    const results = parseRecallResult(json);
    expect(results[0].tags).toEqual([]);
  });

  it("returns empty string for content when both content and text are absent", () => {
    const json = JSON.stringify([{ score: 50, tags: [], id: "1" }]);
    const results = parseRecallResult(json);
    expect(results[0].content).toBe("");
  });

  it("returns null for id when id field is absent", () => {
    const json = JSON.stringify([{ score: 50, content: "note", tags: [] }]);
    const results = parseRecallResult(json);
    expect(results[0].id).toBeNull();
  });
});

describe("parseRecallResult — JSON property fallbacks", () => {
  it("extracts entries from a .results wrapper object", () => {
    const json = JSON.stringify({ results: [{ score: 80, content: "from results", tags: [], id: "r1" }] });
    const results = parseRecallResult(json);
    expect(results).toHaveLength(1);
    expect(results[0].content).toBe("from results");
  });

  it("extracts entries from a .memories wrapper object", () => {
    const json = JSON.stringify({ memories: [{ score: 70, content: "from memories", tags: [], id: "m1" }] });
    const results = parseRecallResult(json);
    expect(results).toHaveLength(1);
    expect(results[0].content).toBe("from memories");
  });

  it("extracts entries from an .entries wrapper object", () => {
    const json = JSON.stringify({ entries: [{ score: 60, content: "from entries", tags: [], id: "e1" }] });
    const results = parseRecallResult(json);
    expect(results).toHaveLength(1);
    expect(results[0].content).toBe("from entries");
  });
});

describe("escHtml", () => {
  it("escapes < and >", () => {
    expect(escHtml("<script>")).toBe("&lt;script&gt;");
  });

  it("escapes &", () => {
    expect(escHtml("a & b")).toBe("a &amp; b");
  });

  it("escapes double quotes", () => {
    expect(escHtml('"hello"')).toBe("&quot;hello&quot;");
  });

  it("leaves safe strings unchanged", () => {
    expect(escHtml("hello world")).toBe("hello world");
  });

  it("returns empty string for null input", () => {
    expect(escHtml(null)).toBe("");
  });

  it("escapes single quotes to &#39;", () => {
    expect(escHtml("it's")).toBe("it&#39;s");
  });
});

describe("escAttr", () => {
  it("escapes single quotes", () => {
    expect(escAttr("it's")).toBe("it\\'s");
  });

  it("replaces newlines with spaces", () => {
    expect(escAttr("line1\nline2")).toBe("line1 line2");
  });

  it("escapes backslashes", () => {
    expect(escAttr("C:\\path")).toBe("C:\\\\path");
  });

  it("removes carriage returns", () => {
    expect(escAttr("line1\rline2")).toBe("line1line2");
  });

  it("returns empty string for null input", () => {
    expect(escAttr(null)).toBe("");
  });

  it.each(["&#39;),pwn()//", "&#x27;),pwn()//", "&apos;),pwn()//", "\\&#39;),pwn()//", "a & b's \"q\" &amp;"])(
    "keeps %s inside an inline handler's string",
    (text) => {
      // What the browser does before compiling an onclick: decode character references.
      const decoded = escAttr(text)
        .replace(/&(#39|#x27|apos|quot|amp);/g, (_: string, n: string) =>
          ({ "#39": "'", "#x27": "'", apos: "'", quot: '"', amp: "&" })[n]!);
      const pwn = vi.fn();
      const got: string[] = [];
      new Function("f", "pwn", `f('${decoded}')`)((s: string) => got.push(s), pwn);
      expect(pwn).not.toHaveBeenCalled();
      expect(got).toEqual([text]);
    },
  );
});

describe("toDateStr", () => {
  it("returns zero-padded yyyy-mm-dd", () => {
    const d = new Date(2026, 4, 20); // May 20 2026
    expect(toDateStr(d)).toBe("2026-05-20");
  });

  it("zero-pads single-digit month and day", () => {
    const d = new Date(2026, 0, 1); // January 1 2026
    expect(toDateStr(d)).toBe("2026-01-01");
  });

  it("zero-pads December correctly", () => {
    const d = new Date(2026, 11, 31); // December 31 2026
    expect(toDateStr(d)).toBe("2026-12-31");
  });
});

describe("vectorizeHealthBanner", () => {
  it("returns null when vectorize is healthy", () => {
    expect(vectorizeHealthBanner({ ok: true, vectorize: { ok: true, indexName: "second-brain-vectors" } })).toBeNull();
  });

  it("returns null when health is null or undefined (no false alarm)", () => {
    expect(vectorizeHealthBanner(null)).toBeNull();
    expect(vectorizeHealthBanner(undefined)).toBeNull();
  });

  it("returns a title and fix command naming the index when it is missing", () => {
    const b = vectorizeHealthBanner({ ok: false, vectorize: { ok: false, indexName: "second-brain-vectors", error: "index not found" } });
    expect(b).not.toBeNull();
    expect(b.title).toContain("second-brain-vectors");
    expect(b.command).toBe(
      "npx wrangler vectorize create second-brain-vectors --dimensions=384 --metric=cosine\n\n"
      + "npx wrangler vectorize create-metadata-index second-brain-vectors --propertyName=workspace_id --type=string",
    );
    expect(b.gui).toContain("Vectorize Edit");
  });

  it("falls back to the default index name when indexName is absent", () => {
    const b = vectorizeHealthBanner({ ok: false, vectorize: { ok: false } });
    expect(b.command).toContain("second-brain-vectors");
  });
});

describe("vectorizeBannerHtml", () => {
  it("includes the title, command, and a How to fix expander", () => {
    const html = vectorizeBannerHtml({ title: "Index missing", command: "npx wrangler create", gui: "grant permission" });
    expect(html).toContain("Index missing");
    expect(html).toContain("npx wrangler create");
    expect(html).toContain("How to fix");
    expect(html).toContain("grant permission");
  });

  it("escapes HTML in every interpolated field (XSS-safe)", () => {
    const html = vectorizeBannerHtml({
      title: 'idx "<img src=x onerror=alert(1)>"',
      command: "a && b <script>",
      gui: "grant & redeploy",
    });
    expect(html).toContain("&lt;img");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&amp;");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script>");
  });
});

describe("syncVectorizeBanner", () => {
  it("mounts the banner and offsets the body when a banner is given", () => {
    const doc = makeFakeDoc();
    const banner = vectorizeHealthBanner({ ok: false, vectorize: { ok: false, indexName: "second-brain-vectors" } });
    const el = syncVectorizeBanner(doc, banner);
    expect(el).not.toBeNull();
    expect(doc.getElementById("vectorize-banner")).toBe(el);
    expect(el.innerHTML).toContain("second-brain-vectors");
    expect(doc.body.style.paddingTop).toBe("24px");
  });

  it("re-offsets the body when the fix steps open and the banner grows", () => {
    const doc = makeFakeDoc();
    const listeners: Record<string, () => void> = {};
    const create = doc.createElement;
    doc.createElement = () => ({ ...create(), querySelector: () => ({ addEventListener: (ev: string, fn: () => void) => { listeners[ev] = fn; } }) });
    const el = syncVectorizeBanner(doc, { title: "t", command: "c", gui: "g" });
    expect(doc.body.style.paddingTop).toBe("24px");
    el.offsetHeight = 140;
    listeners.toggle();
    expect(doc.body.style.paddingTop).toBe("140px");
  });

  it("reuses the existing element and updates its content instead of recreating", () => {
    const doc = makeFakeDoc();
    const first = syncVectorizeBanner(doc, { title: "first", command: "c", gui: "g" });
    const second = syncVectorizeBanner(doc, { title: "second", command: "c", gui: "g" });
    expect(second).toBe(first);
    expect(first.innerHTML).toContain("second");
  });

  it("removes the banner and clears the body offset when banner is null", () => {
    const doc = makeFakeDoc();
    syncVectorizeBanner(doc, { title: "t", command: "c", gui: "g" });
    expect(doc.getElementById("vectorize-banner")).not.toBeNull();
    const res = syncVectorizeBanner(doc, null);
    expect(res).toBeNull();
    expect(doc.getElementById("vectorize-banner")).toBeNull();
    expect(doc.body.style.paddingTop).toBe("");
  });
});

describe("workspaceFilterChip", () => {
  it("returns null when supported is true (filtering healthy)", () => {
    expect(workspaceFilterChip({ team: true, vectorize: { workspaceFilter: { supported: true, degradedQueries: 0, latchedAt: null } } })).toBeNull();
  });

  it("returns null when supported is null (fresh isolate, never queried)", () => {
    expect(workspaceFilterChip({ team: true, vectorize: { workspaceFilter: { supported: null, degradedQueries: 0, latchedAt: null } } })).toBeNull();
  });

  it("returns null when health, vectorize, or workspaceFilter is absent (no false alarm)", () => {
    expect(workspaceFilterChip(null)).toBeNull();
    expect(workspaceFilterChip(undefined)).toBeNull();
    expect(workspaceFilterChip({})).toBeNull();
    expect(workspaceFilterChip({ vectorize: {} })).toBeNull();
  });

  it("returns a chip with a title when supported is false (degraded) on a TEAM brain", () => {
    const chip = workspaceFilterChip({ team: true, vectorize: { workspaceFilter: { supported: false, degradedQueries: 3, latchedAt: 123 } } });
    expect(chip).not.toBeNull();
    expect(chip.title).toBeTruthy();
    // Never implies data leakage — every hydration stays scoped at the SQL
    // layer regardless of filter support.
    expect(chip.title.toLowerCase()).not.toContain("leak");
  });

  it("returns null when supported is false but the brain is SOLO (team: false) — no layer UI exists to explain", () => {
    expect(workspaceFilterChip({ team: false, vectorize: { workspaceFilter: { supported: false, degradedQueries: 3, latchedAt: 123 } } })).toBeNull();
  });

  it("returns null when supported is false and `team` is absent entirely (same as false)", () => {
    expect(workspaceFilterChip({ vectorize: { workspaceFilter: { supported: false, degradedQueries: 3, latchedAt: 123 } } })).toBeNull();
  });
});

describe("syncWorkspaceFilterChip", () => {
  it("mounts the chip when given one, and does nothing (no element) when null", () => {
    const doc = makeFakeDoc();
    const chip = workspaceFilterChip({ team: true, vectorize: { workspaceFilter: { supported: false, degradedQueries: 1, latchedAt: null } } });
    const el = syncWorkspaceFilterChip(doc, chip, 0);
    expect(el).not.toBeNull();
    expect(doc.getElementById("vectorize-filter-chip")).toBe(el);
    expect(el.textContent).toBeTruthy();

    const doc2 = makeFakeDoc();
    const notDegraded = workspaceFilterChip({ vectorize: { workspaceFilter: { supported: true, degradedQueries: 0, latchedAt: null } } });
    const el2 = syncWorkspaceFilterChip(doc2, notDegraded, 0);
    expect(el2).toBeNull();
    expect(doc2.getElementById("vectorize-filter-chip")).toBeNull();

    const doc3 = makeFakeDoc();
    const nullState = workspaceFilterChip({ vectorize: { workspaceFilter: { supported: null, degradedQueries: 0, latchedAt: null } } });
    const el3 = syncWorkspaceFilterChip(doc3, nullState, 0);
    expect(el3).toBeNull();
    expect(doc3.getElementById("vectorize-filter-chip")).toBeNull();
  });

  it("stacks below whatever offsetTop it is given, so it never overlaps the vectorize banner", () => {
    const doc = makeFakeDoc();
    const chip = { title: "degraded" };
    const el = syncWorkspaceFilterChip(doc, chip, 24);
    expect(el.style.top).toBe("24px");
  });

  it("removes the chip and clears the body offset when chip is null", () => {
    const doc = makeFakeDoc();
    syncWorkspaceFilterChip(doc, { title: "degraded" }, 0);
    expect(doc.getElementById("vectorize-filter-chip")).not.toBeNull();
    const res = syncWorkspaceFilterChip(doc, null, 0);
    expect(res).toBeNull();
    expect(doc.getElementById("vectorize-filter-chip")).toBeNull();
    expect(doc.body.style.paddingTop).toBe("");
  });
});

/**
 * The CSV primitives behind the activity export.
 *
 * Two properties are worth pinning. RFC 4180 quoting, which is what makes a
 * comma or a newline inside a member's name survive the trip; and the leading
 * apostrophe on a cell that starts =, +, - or @, which is not about CSV at all
 * — those cells are FORMULAS to Excel, Numbers and Sheets, and this file is an
 * audit log full of names and memory titles that people type.
 */
describe("csvCell", () => {
  it("always quotes, and doubles an internal quote", () => {
    expect(csvCell('a"b')).toBe('"a""b"');
    expect(csvCell("plain")).toBe('"plain"');
  });

  it("carries a comma and a newline through intact", () => {
    expect(csvCell("a,b")).toBe('"a,b"');
    expect(csvCell("a\nb")).toBe('"a\nb"');
  });

  it("renders nothing as an empty cell, but zero as zero", () => {
    expect(csvCell(null)).toBe('""');
    expect(csvCell(undefined)).toBe('""');
    // The falsy trap: 0 is a value, not an absence.
    expect(csvCell(0)).toBe('"0"');
    expect(csvCell(false)).toBe('"false"');
    expect(csvCell("")).toBe('""');
  });

  it("defuses every cell a spreadsheet would run as a formula", () => {
    expect(csvCell("=1+1")).toBe("\"'=1+1\"");
    expect(csvCell("+1")).toBe("\"'+1\"");
    expect(csvCell("-1")).toBe("\"'-1\"");
    expect(csvCell("@SUM(A1)")).toBe("\"'@SUM(A1)\"");
    expect(csvCell("\tcmd")).toBe("\"'\tcmd\"");
    expect(csvCell("\rcmd")).toBe("\"'\rcmd\"");
    // The real one: a memory someone titled to attack whoever opens the export.
    expect(csvCell('=cmd|\' /C calc\'!A0')).toBe("\"'=cmd|' /C calc'!A0\"");
  });

  it("leaves a cell that merely contains one of those characters alone", () => {
    expect(csvCell("a=b")).toBe('"a=b"');
    expect(csvCell("Anne-Marie")).toBe('"Anne-Marie"');
  });

  it("defuses a formula that hides behind leading whitespace", () => {
    // OWASP's set is about the FIRST character, and a spreadsheet that trims
    // before it parses sees " =1+1" as the formula. Belt and braces on the one
    // file the person with the most access opens.
    expect(csvCell(" =1+1")).toBe("\"' =1+1\"");
    expect(csvCell("  +1")).toBe("\"'  +1\"");
    expect(csvCell("\n=1+1")).toBe("\"'\n=1+1\"");
    expect(csvCell("\t @SUM(A1)")).toBe("\"'\t @SUM(A1)\"");
    expect(csvCell(" -1")).toBe("\"' -1\"");
  });

  it("still leaves leading whitespace that leads nowhere alone", () => {
    // Only whitespace-then-formula is guarded. An indented name is a name.
    expect(csvCell(" Anne-Marie")).toBe('" Anne-Marie"');
    expect(csvCell("  hello")).toBe('"  hello"');
    expect(csvCell("   ")).toBe('"   "');
    expect(csvCell("\n")).toBe('"\n"');
  });
});

describe("csvDocument", () => {
  it("puts the header first and separates rows with CRLF, per RFC 4180", () => {
    expect(csvDocument(["a"], [["b"]])).toBe('"a"\r\n"b"');
  });

  it("keeps the columns in the order it was given and the rows in theirs", () => {
    const doc = csvDocument(
      ["when", "who"],
      [
        ["2026-08-01", "Ada"],
        ["2026-08-02", "Bob"],
      ],
    );
    expect(doc).toBe('"when","who"\r\n"2026-08-01","Ada"\r\n"2026-08-02","Bob"');
  });

  it("is a header alone when there are no rows", () => {
    expect(csvDocument(["a", "b"], [])).toBe('"a","b"');
  });
});

/**
 * The "shared" badge, which is now ONE implementation with two callers.
 *
 * `makeRecentCard` built this expression inline and the review queue built
 * nothing, so a member ruling on a pattern could not tell their own
 * half-formed thought from something the whole team can read. The fix is not a
 * second chip that looks like the first — it is this function, called from
 * both, so a change to it changes both surfaces by construction.
 *
 * `teamMode` is a parameter and not the global, for the reason
 * `workspaceFilterChip` takes `health`: this file loads before `api.js`
 * declares TEAM_MODE, and a pure helper that reads a binding from three
 * modules downstream is only pure by accident. It is also what lets these
 * assertions call it directly instead of standing up a whole sandbox.
 */
describe("layerChipHtml", () => {
  it("names the author on a shared row", () => {
    const html = layerChipHtml({ workspace: "company", actor_name: "Second Brain" }, true);
    expect(html).toContain("tag-chip--shared");
    expect(html).toContain("shared · Second Brain");
    expect(html).toContain("ti-users-group");
    expect(html).toContain("Visible to the whole team");
  });

  it("renders the bare chip when there is no author, and never the word null", () => {
    const html = layerChipHtml({ workspace: "company", actor_name: null }, true);
    expect(html).toContain("tag-chip--shared");
    expect(html).toContain("</i> shared</span>");
    expect(html).not.toContain("null");
    expect(html).not.toContain("·");
  });

  it("stays silent on a personal row, a system row, a legacy row, no row at all, and a solo brain", () => {
    // Five branches, five assertions. The last is the one that matters most:
    // a helper relying only on the DATA guard would badge a solo brain the day
    // someone gave one of its rows a company workspace. The row projection
    // emits `workspace` on every row, so all of these arrive in practice —
    // "system" is what the rows nobody authored surface as, and a legacy row
    // whose column was never backfilled arrives with the empty string.
    expect(layerChipHtml({ workspace: "personal", actor_name: "Second Brain" }, true)).toBe("");
    expect(layerChipHtml({ workspace: "system", actor_name: "Second Brain" }, true)).toBe("");
    expect(layerChipHtml({ workspace: "", actor_name: "Second Brain" }, true)).toBe("");
    expect(layerChipHtml(null, true)).toBe("");
    expect(layerChipHtml({ workspace: "company", actor_name: "Second Brain" }, false)).toBe("");
  });

  it("escapes an author name in both the text and the title", () => {
    const html = layerChipHtml({ workspace: "company", actor_name: "<script>" }, true);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    // And the title attribute is still a single well-formed attribute.
    expect(html).toContain('title="Visible to the whole team');
  });
});

/**
 * providerName() is the {provider} in a sentence ("by the Notion sync"), a
 * different job from sourceBadge's lowercase chip label - the two must not
 * be collapsed into one function just because they both read a source id.
 */
describe("providerName", () => {
  it("names a synced integration by its brand", () => {
    expect(providerName("notion")).toBe("Notion");
    expect(providerName("calendar-google")).toBe("Google Calendar");
    expect(providerName("email-icloud")).toBe("iCloud Mail");
  });

  it("names a source that is not a synced integration", () => {
    expect(providerName("github")).toBe("GitHub");
    expect(providerName("git-hook")).toBe("Git");
    expect(providerName("obsidian")).toBe("Obsidian");
  });

  it("passes an unknown id through unchanged, rather than showing nothing", () => {
    expect(providerName("some-future-provider")).toBe("some-future-provider");
  });

  it("passes null/empty through unchanged", () => {
    expect(providerName(null)).toBe(null);
    expect(providerName("")).toBe("");
  });
});
