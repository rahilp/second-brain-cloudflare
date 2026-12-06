/**
 * The dashboard's three message catalogs, checked against each other.
 *
 * The English and Italian halves are constrained by the UI tests, but nothing
 * compared a new locale's key set to them. A missing Chinese key silently falls
 * back to English, and a missing placeholder silently renders `{token}`. Both
 * are cheap to catch here and expensive to notice in a screenshot.
 */
import { describe, it, expect } from "vitest";

const i18n = require("../../public/js/i18n.js");
const catalogs = i18n.I18N_CATALOGS as Record<string, Record<string, unknown>>;

type Catalog = Record<string, unknown>;

function flatten(node: unknown, prefix = ""): Map<string, unknown> {
  const out = new Map<string, unknown>();
  if (node === null || typeof node !== "object" || Array.isArray(node)) {
    out.set(prefix, node);
    return out;
  }
  for (const [key, value] of Object.entries(node as Catalog)) {
    const path = prefix ? `${prefix}.${key}` : key;
    for (const [k, v] of flatten(value, path)) out.set(k, v);
  }
  return out;
}

const flat = Object.fromEntries(
  Object.entries(catalogs).map(([locale, catalog]) => [
    locale,
    flatten(catalog),
  ]),
);

const base = flat.en;
const placeholders = (value: unknown) =>
  [...String(value ?? "").matchAll(/\{(\w+)\}/g)]
    .map((match) => match[1])
    .sort();

describe("the dashboard's message catalogs", () => {
  it("carries the same keys in English, Italian and Chinese", () => {
    // Vacuity guard: a flatten that silently returned nothing would make the
    // equality below pass forever.
    expect(base.size).toBeGreaterThan(1000);
    for (const locale of ["it", "zh"]) {
      expect([...flat[locale].keys()].sort()).toEqual([...base.keys()].sort());
    }
  });

  it("has no leaf that is not a string", () => {
    for (const [locale, catalog] of Object.entries(flat)) {
      for (const [path, value] of catalog) {
        expect(typeof value, `${locale} ${path}`).toBe("string");
      }
    }
  });

  it("keeps every English placeholder in the translated catalogs", () => {
    for (const [path, english] of base) {
      const expected = placeholders(english);
      for (const locale of ["it", "zh"]) {
        expect(
          placeholders(flat[locale].get(path)),
          `${locale} ${path}`,
        ).toEqual(expected);
      }
    }
  });

  it("actually translates the Chinese navigation and language labels", () => {
    expect(i18n.I18N_ZH.nav.home).toBe("首页");
    expect(i18n.I18N_ZH.nav.memories).toBe("记忆");
    expect(i18n.I18N_ZH.menu.localeZh).toBe("简体中文");
    expect(i18n.I18N_ZH.auth.connect).toBe("连接");
  });
});
