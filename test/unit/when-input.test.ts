/**
 * Explicit `when` input validation, shared by MCP remember/append and
 * POST /capture (src/when/input.ts). The caller decided the date; this only
 * checks it parses and is not absurdly far out.
 */
import { describe, it, expect } from "vitest";
import { parseExplicitWhen, WHEN_KIND_VALUES, WHEN_MAX_FUTURE_MS } from "../../src/when/input";

const NOW = Date.UTC(2026, 0, 1);

describe("parseExplicitWhen", () => {
  it("accepts an ISO date and defaults when_kind to wake", () => {
    const result = parseExplicitWhen("2026-06-15", undefined, NOW);
    expect(result.error).toBeUndefined();
    expect(result.value?.at).toBe(Date.parse("2026-06-15"));
    expect(result.value?.kind).toBe("wake");
    expect(result.value?.source).toBe("explicit");
  });

  it("accepts an ISO datetime with an explicit when_kind", () => {
    const result = parseExplicitWhen("2026-06-15T09:00:00Z", "due", NOW);
    expect(result.error).toBeUndefined();
    expect(result.value?.at).toBe(Date.parse("2026-06-15T09:00:00Z"));
    expect(result.value?.kind).toBe("due");
  });

  it.each(["due", "event", "wake"] as const)("accepts when_kind %s", (kind) => {
    const result = parseExplicitWhen("2026-06-15", kind, NOW);
    expect(result.value?.kind).toBe(kind);
  });

  it("rejects an unparseable string", () => {
    const result = parseExplicitWhen("not a date", undefined, NOW);
    expect(result.error).toMatch(/parseable/);
    expect(result.value).toBeUndefined();
  });

  it.each(["2026-02-29", "2026-13-01", "2026-06-15T25:00", "2026-06-15 09:60:00"])(
    "rejects an out-of-range bare when instead of rolling it forward: %s",
    (when) => {
      const result = parseExplicitWhen(when, "due", NOW, "America/New_York");
      expect(result.error).toMatch(/parseable/);
      expect(result.value).toBeUndefined();
    },
  );

  it.each(["2026-02-30T09:00Z", "2026-02-30T09:00:00-05:00", "2026-04-31T09:00+02:00"])(
    "rejects a nonexistent calendar day with an explicit timezone: %s",
    (when) => {
      const result = parseExplicitWhen(when, "due", NOW, "America/New_York");
      expect(result).toEqual({ error: "when must be a parseable ISO 8601 date or datetime" });
    },
  );

  it.each(["Feb 30 2026 09:00:00 GMT-0500", "Feb 28 2026 09:00:00 GMT-0500", "2026-02-28Z"])(
    "rejects an offset value outside the ISO datetime grammar: %s",
    (when) => {
      const result = parseExplicitWhen(when, "due", NOW, "America/New_York");
      expect(result).toEqual({ error: "when must be a parseable ISO 8601 date or datetime" });
    },
  );

  it.each([
    ["2028-02-29T09:00Z", Date.UTC(2028, 1, 29, 9)],
    ["2026-02-28T24:00Z", Date.UTC(2026, 2, 1)],
    ["2026-02-28T23:00-05:00", Date.UTC(2026, 2, 1, 4)],
    ["2026-02-28T09:00:00.123+0200", Date.UTC(2026, 1, 28, 7, 0, 0, 123)],
    ["2026-02-28 09:00:00+02:00", Date.UTC(2026, 1, 28, 7)],
  ])("preserves the instant represented by a valid explicit timezone: %s", (when, at) => {
    const result = parseExplicitWhen(when, "due", NOW, "America/New_York");
    expect(result.error).toBeUndefined();
    expect(result.value?.at).toBe(at);
  });

  it("rejects an empty string", () => {
    const result = parseExplicitWhen("   ", undefined, NOW);
    expect(result.error).toMatch(/parseable/);
  });

  it("rejects an invalid when_kind", () => {
    const result = parseExplicitWhen("2026-06-15", "someday", NOW);
    expect(result.error).toMatch(/when_kind must be one of/);
  });

  it("rejects a date more than 5 years in the future", () => {
    const tooFar = new Date(NOW + WHEN_MAX_FUTURE_MS + 86400000).toISOString();
    const result = parseExplicitWhen(tooFar, undefined, NOW);
    expect(result.error).toMatch(/5 years/);
  });

  it("accepts a date exactly at the 5-year boundary", () => {
    const atBoundary = new Date(NOW + WHEN_MAX_FUTURE_MS).toISOString();
    const result = parseExplicitWhen(atBoundary, undefined, NOW);
    expect(result.error).toBeUndefined();
  });

  it("accepts a past date — retroactive reminders are not restricted", () => {
    const result = parseExplicitWhen("2020-01-01", undefined, NOW);
    expect(result.error).toBeUndefined();
    expect(result.value?.at).toBe(Date.parse("2020-01-01"));
  });

  it("exposes the three when_kind values", () => {
    expect(WHEN_KIND_VALUES).toEqual(["due", "event", "wake"]);
  });

  describe("Finding 5 (revised) — deterministic, configured-timezone normalization", () => {
    it("a bare date normalizes to midnight UTC when no timezone is configured (the default)", () => {
      const result = parseExplicitWhen("2026-06-15", undefined, NOW);
      expect(result.value?.at).toBe(Date.UTC(2026, 5, 15));
    });

    it("a bare datetime with no offset is treated as UTC when no timezone is configured", () => {
      const result = parseExplicitWhen("2026-06-15T09:00:00", undefined, NOW);
      expect(result.error).toBeUndefined();
      expect(result.value?.at).toBe(Date.UTC(2026, 5, 15, 9, 0, 0));
    });

    it("an explicit Z is unaffected", () => {
      const result = parseExplicitWhen("2026-06-15T09:00:00Z", undefined, NOW);
      expect(result.value?.at).toBe(Date.UTC(2026, 5, 15, 9, 0, 0));
    });

    it("an explicit offset is honored rather than overridden", () => {
      const result = parseExplicitWhen("2026-06-15T09:00:00+02:00", undefined, NOW);
      expect(result.value?.at).toBe(Date.parse("2026-06-15T09:00:00+02:00"));
      expect(result.value?.at).toBe(Date.UTC(2026, 5, 15, 7, 0, 0));
    });

    it("an explicit offset is honored even when a timezone is configured — the offset always wins", () => {
      const result = parseExplicitWhen("2026-06-15T09:00:00+02:00", undefined, NOW, "America/New_York");
      expect(result.value?.at).toBe(Date.UTC(2026, 5, 15, 7, 0, 0));
    });

    it("a bare date anchors midnight in the CONFIGURED timezone, not UTC", () => {
      // 2026-06-15 is daylight time in New York: midnight Eastern is 04:00 UTC.
      const result = parseExplicitWhen("2026-06-15", undefined, NOW, "America/New_York");
      expect(result.value?.at).toBe(Date.UTC(2026, 5, 15, 4, 0, 0));
    });

    it("a bare (offsetless) datetime anchors its wall-clock time in the CONFIGURED timezone — supersedes the old always-UTC rule", () => {
      const result = parseExplicitWhen("2026-06-15T09:00:00", undefined, NOW, "America/New_York");
      expect(result.value?.at).toBe(Date.UTC(2026, 5, 15, 13, 0, 0));
    });
  });
});
