import { describe, it, expect } from "vitest";
import { parseTimePhrase } from "../../src/text/temporal";

const NOW = new Date("2026-05-20T12:00:00.000Z").getTime();
const DAY = 86400000;

describe("parseTimePhrase", () => {
  it("turns one explicit month and day into an exact one-day range", () => {
    const r = parseTimePhrase("why was the quartz record revised on August 17", NOW);
    expect(r).toEqual({
      after: Date.UTC(2025, 7, 17),
      before: Date.UTC(2025, 7, 18),
      cleanQuery: "why was the quartz record revised",
    });
  });

  it("honors an explicit year and removes adjacent punctuation", () => {
    const r = parseTimePhrase("quartz record, August 17, 2024?", NOW);
    expect(r).toEqual({
      after: Date.UTC(2024, 7, 17),
      before: Date.UTC(2024, 7, 18),
      cleanQuery: "quartz record?",
    });
  });

  it("does not hard-filter comparisons containing multiple explicit dates", () => {
    const query = "why did the quartz record move from June 3 to May 31";
    expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
  });

  it("rejects invalid explicit calendar dates", () => {
    const query = "quartz record on February 31";
    expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
  });
  it("parses 'last 7 days'", () => {
    const r = parseTimePhrase("notes from last 7 days", NOW);
    expect(r.after).toBeCloseTo(NOW - 7 * DAY, -4);
    expect(r.cleanQuery).toBe("notes from");
  });

  it("parses 'yesterday'", () => {
    const r = parseTimePhrase("yesterday meeting notes", NOW);
    expect(r.after).toBeDefined();
    expect(r.before).toBeDefined();
    expect(r.before! - r.after!).toBe(DAY);
  });

  it("parses 'today'", () => {
    const r = parseTimePhrase("today", NOW);
    expect(r.after).toBeDefined();
    expect(r.before).toBeUndefined();
  });

  it("parses 'last week'", () => {
    const r = parseTimePhrase("last week tasks", NOW);
    expect(r.after).toBeCloseTo(NOW - 7 * DAY, -4);
  });

  it("returns query unchanged when no temporal phrase", () => {
    const r = parseTimePhrase("machine learning notes", NOW);
    expect(r.after).toBeUndefined();
    expect(r.before).toBeUndefined();
    expect(r.cleanQuery).toBe("machine learning notes");
  });

  it("is case-insensitive", () => {
    const r = parseTimePhrase("LAST 3 DAYS", NOW);
    expect(r.after).toBeCloseTo(NOW - 3 * DAY, -4);
  });

  it("parses 'last month' as the whole of the previous calendar month", () => {
    const r = parseTimePhrase("last month", NOW);
    // NOW is 20 May 2026 UTC, so "last month" is April: [1 Apr, 1 May) UTC —
    // the parser's default timezone, pinned explicitly rather than matching
    // whatever zone the test runner's host happens to be in.
    expect(r.after).toBe(Date.UTC(2026, 3, 1));
    expect(r.before).toBe(Date.UTC(2026, 4, 1));
    // The discriminating property against "this month": the window closes
    // before now, so today is outside it.
    expect(r.before!).toBeLessThanOrEqual(NOW);
  });

  // The bare phrase can't exercise phrase-stripping — replacing the whole query
  // leaves an empty string, and the parser falls back to returning it intact.
  it("strips 'last month' out of a longer query", () => {
    const r = parseTimePhrase("last month invoices", NOW);
    expect(r.cleanQuery).toBe("invoices");
    expect(r.after).toBe(Date.UTC(2026, 3, 1));
  });

  it("'this week' called on a Sunday walks back 6 days to Monday", () => {
    // Jan 4, 2026 is a Sunday (Jan 1 = Thursday, +3 = Sunday)
    const sunday = Date.UTC(2026, 0, 4, 12, 0, 0);
    const r = parseTimePhrase("this week", sunday);
    // Expected Monday = Dec 29, 2025 (midnight UTC)
    const expectedMonday = Date.UTC(2025, 11, 29);
    expect(r.after).toBe(expectedMonday);
  });

  it("parses 'around month day' and sets a 6-day window centred on that date", () => {
    const r = parseTimePhrase("around january 4", NOW);
    expect(r.after).toBeDefined();
    expect(r.before).toBeDefined();
    expect(r.before! - r.after!).toBe(6 * DAY);
  });

  describe("a month and day with no year means the most recent one", () => {
    const NEW_YEAR = Date.UTC(2027, 0, 1, 17);
    const dayOf = (query: string, now: number, timezone?: string) => parseTimePhrase(query, now, timezone).after;

    it("looks back to last year just after New Year", () => {
      expect(parseTimePhrase("quartz ledger on August 17", NEW_YEAR)).toEqual({
        after: Date.UTC(2026, 7, 17), before: Date.UTC(2026, 7, 18), cleanQuery: "quartz ledger",
      });
      expect(dayOf("notes on December 31", NEW_YEAR)).toBe(Date.UTC(2026, 11, 31));
    });

    it("keeps today in this year and sends tomorrow to last year", () => {
      expect(dayOf("notes on January 1", NEW_YEAR)).toBe(Date.UTC(2027, 0, 1));
      expect(dayOf("notes on January 2", NEW_YEAR)).toBe(Date.UTC(2026, 0, 2));
    });

    it("decides what today is in the brain's timezone", () => {
      const now = Date.UTC(2027, 0, 1, 3); // still December 31 in New York
      expect(dayOf("notes on January 1", now, "America/New_York")).toBe(Date.UTC(2026, 0, 1, 5));
      expect(dayOf("notes on December 31", now, "America/New_York")).toBe(Date.UTC(2026, 11, 31, 5));
    });

    it("keeps a year that was given, even a future one", () => {
      expect(dayOf("notes on August 17, 2027", NEW_YEAR)).toBe(Date.UTC(2027, 7, 17));
    });

    it("finds the last February 29 from a year that has none", () => {
      expect(dayOf("notes on February 29", NEW_YEAR)).toBe(Date.UTC(2024, 1, 29));
    });

    it("applies to 'around' too, where a date up to 3 days ahead is still the coming one", () => {
      expect(dayOf("around August 17", NEW_YEAR)).toBe(Date.UTC(2026, 7, 14));
      expect(dayOf("around January 4", NEW_YEAR)).toBe(Date.UTC(2027, 0, 1));
      expect(dayOf("around January 5", NEW_YEAR)).toBe(Date.UTC(2026, 0, 2));
      expect(dayOf("around January 1", Date.UTC(2026, 11, 30, 12))).toBe(Date.UTC(2026, 11, 29));
    });
  });

  describe("month-day text that is not a question date", () => {
    it("does not filter a month-day name embedded in a proper noun", () => {
      const query = "What time does the Aug 8 Velmora Cafe open?";
      expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
    });

    it("does not filter a month-day name followed by more than one capitalized word", () => {
      const query = "Where is the Jun 3 Northgate Supply Co warehouse?";
      expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
    });

    it("does not treat 'as of <date>' as a created-on-that-day filter", () => {
      const query = "Where was the Velmora studio lease as of April 15, 2026?";
      expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
    });

    it("does not treat a bare 'as of <date>' as a filter", () => {
      const query = "as of Aug 12, 2026";
      expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
    });

    it("is case-insensitive about 'as of'", () => {
      const query = "As Of August 17, 2024, where did the lease stand?";
      expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
    });

    it("still filters a genuine date elsewhere in a query that also names a month-day place", () => {
      const query = "The Aug 8 Velmora Cafe reopened on September 3";
      expect(parseTimePhrase(query, NOW)).toEqual({
        after: Date.UTC(2025, 8, 3),
        before: Date.UTC(2025, 8, 4),
        cleanQuery: "The Aug 8 Velmora Cafe reopened",
      });
    });

    it("leaves a street number alone", () => {
      const query = "notes about the 123 Main Street lease";
      expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
    });

    it("leaves 'Route 66' alone", () => {
      const query = "Route 66 roadtrip planning notes";
      expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
    });

    it("leaves a version string alone", () => {
      const query = "release notes for version 4.2.7";
      expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
    });

    it("leaves 'May' used as a person's name alone", () => {
      const query = "May Chen's quarterly report";
      expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
    });
  });

  // Cross-vendor review (T-0105.3, then T-0105.4) found two rounds of edge cases in the
  // proper-noun/as-of check. Simplified to the safe failure mode: a wrong filter hides the right
  // memory, a missing filter only broadens results. A preposition never rescues a date by
  // itself: "by/until/before/after/since/from" have range meaning this parser doesn't implement,
  // so a date they introduce produces no filter at all, never a same-day window. A bare or
  // "on"-led date is genuine only when nothing follows it, or what follows is a timezone/time
  // expression; any other following text (a name, a description, capitalized or not) means it
  // isn't standing alone as a date.
  describe("review round: safe-failure-mode prepositions and timezones", () => {
    it("keeps a month-day business name with lowercase styling", () => {
      const query = "What time does the May 5 cafe open?";
      expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
    });

    it("keeps a real date followed by a multi-word timezone qualifier", () => {
      const result = parseTimePhrase("What happened on May 5 New York time?", NOW);
      expect(result.after).toBe(Date.UTC(2026, 4, 5));
      expect(result.before).toBe(Date.UTC(2026, 4, 6));
    });

    it("never turns 'since <date>' into a same-day window, even with no trailing text", () => {
      const query = "open since Jun 3";
      expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
    });

    it("never turns 'until <date>' into a same-day window, even with a timezone qualifier", () => {
      const query = "closed until Aug 9 Pacific time";
      expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
    });

    it("never turns 'by <date>' into a same-day window (the reported deadline case)", () => {
      const query = "Was the work done by March 3 Paris time?";
      expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
    });

    it("keeps a venue name with no leading article or preposition at all", () => {
      const query = "May 5 Cafe on Main opening hours";
      expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
    });

    it("keeps a venue name even when a preceding 'on' means 'about', not a date anchor", () => {
      const query = "Notes on May 5 Cafe on Main";
      expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
    });

    it("recognizes an ordinal date", () => {
      const result = parseTimePhrase("What happened on May 5th?", NOW);
      expect(result.after).toBe(Date.UTC(2026, 4, 5));
      expect(result.before).toBe(Date.UTC(2026, 4, 6));
    });

    it("leaves a month without a day alone", () => {
      const query = "open since May";
      expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
    });

    it("keeps a lowercase business name introduced by an indefinite article", () => {
      const query = "reviewed a dec 2 bakery menu";
      expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
    });

    it("keeps an uppercase business name introduced by an indefinite article", () => {
      const query = "found an Apr 12 Meridian diner receipt";
      expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
    });

    it("does not normalize a nonexistent around-date into another month", () => {
      const query = "notes from around Feb 30";
      expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
    });

    it("does not normalize a nonexistent around-date given as an abbreviation", () => {
      const query = "around Apr 31 plans";
      expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
    });

    // Deferred: "as of yesterday" becoming a created-at filter is Track 2 as-of semantics (an
    // as-of read, not a creation-window filter), not this round's fix. Tracked for T2 lane C.
    it.skip("does not turn relative as-of language into a created-at filter", () => {
      const query = "What was true as of yesterday?";
      expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
    });
  });

  describe("phrasing this parser intentionally does not date-filter yet", () => {
    // "last <weekday>" and a bare "in <month>" are not part of T-0089.2.5's bug (misreading
    // month-day names and "as of" phrasing as filters). Adding either here would also add a new
    // hard filter to real "during <month>" query text in the temporal-during eval category,
    // which is report-only pending Track 2's as-of gate — out of scope for this fix. Both fall
    // through untouched today, same as any other non-temporal query text.
    it("passes 'last Tuesday' through unfiltered", () => {
      const query = "last Tuesday";
      expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
    });

    it("passes a bare 'in March' through unfiltered", () => {
      const query = "in March";
      expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
    });
  });

  // T-0105.4 found the safe-name-follower guard lived only in the explicit month-day block:
  // "around May 5th Cafe" still became a six-day filter through the "around" handler, which never
  // checked what followed its match. The guard belongs to every handler that can match
  // month-day-shaped text, so a name or description right after it is ambiguous with a business
  // name the way "yesterday"/"last week" never are ("yesterday Cafe" isn't a name pattern the way
  // "Aug 8 Cafe" is). This walks each group's own trigger phrasing to prove the guard is shared
  // (not re-implemented or re-forgotten) where it applies, and confirms it deliberately does not
  // apply where there is no such ambiguity to guard against.
  describe("structural: the safe-name-follower guard is shared across month-day handlers", () => {
    const MONTH_DAY_HANDLERS: Array<[string, string]> = [
      ["around month-day, ordinal", "around May 5th"],
      ["on month-day", "on May 5"],
      ["bare month-day", "May 5"],
      ["on month-day, ordinal", "on May 5th"],
    ];

    for (const [label, trigger] of MONTH_DAY_HANDLERS) {
      describe(label, () => {
        it("filters on its own, unsuffixed", () => {
          expect(parseTimePhrase(trigger, NOW).after).toBeDefined();
        });

        it("gives no filter when followed by a capitalized name", () => {
          const query = `${trigger} Cafe`;
          expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
        });

        it("gives no filter when followed by a multi-word capitalized name", () => {
          const query = `${trigger} Street Fair`;
          expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
        });

        it("keeps filtering when followed by a 'time' timezone qualifier", () => {
          const base = parseTimePhrase(trigger, NOW);
          const withZone = parseTimePhrase(`${trigger} Paris time`, NOW);
          expect(withZone.after).toBe(base.after);
          expect(withZone.before).toBe(base.before);
        });

        it("keeps filtering when followed by an explicit zone abbreviation", () => {
          const base = parseTimePhrase(trigger, NOW);
          const withZone = parseTimePhrase(`${trigger} UTC`, NOW);
          expect(withZone.after).toBe(base.after);
          expect(withZone.before).toBe(base.before);
        });
      });
    }

    it("reproduces the exact review repro: an ordinal venue name after 'around'", () => {
      const query = "What is around May 5th Cafe?";
      expect(parseTimePhrase(query, NOW)).toEqual({ cleanQuery: query });
    });

    const RELATIVE_PHRASE_HANDLERS: Array<[string, string]> = [
      ["last N days", "last 7 days"],
      ["last N weeks", "last 2 weeks"],
      ["last week", "last week"],
      ["this week", "this week"],
      ["last month", "last month"],
      ["this month", "this month"],
      ["yesterday", "yesterday"],
      ["today", "today"],
    ];

    for (const [label, trigger] of RELATIVE_PHRASE_HANDLERS) {
      it(`${label}: has no name-collision risk, so a following name does not suppress its filter`, () => {
        const base = parseTimePhrase(trigger, NOW);
        const withName = parseTimePhrase(`${trigger} Cafe`, NOW);
        expect(withName.after).toBe(base.after);
        expect(withName.before).toBe(base.before);
      });
    }
  });

  // T-0089.2.2: relative phrases ("yesterday", "today", "this/last week or month")
  // read the wall-clock day in the brain's configured TIMEZONE, not always UTC —
  // a Pacific brain's "yesterday" at 11:30pm local is still yesterday there, even
  // though UTC has already turned over to the next calendar day.
  describe("TIMEZONE", () => {
    it("'yesterday' at 23:30 America/Los_Angeles bounds the Pacific day", () => {
      // 2026-05-21T06:30:00Z is 2026-05-20T23:30:00 in Los Angeles (PDT, UTC-7).
      const nowInLA = Date.UTC(2026, 4, 21, 6, 30, 0);
      const r = parseTimePhrase("yesterday meeting notes", nowInLA, "America/Los_Angeles");
      // "Yesterday" from a Pacific May 20 is May 19: [midnight May 19 PDT, midnight May 20 PDT).
      expect(r.after).toBe(Date.UTC(2026, 4, 19, 7, 0, 0));
      expect(r.before).toBe(Date.UTC(2026, 4, 20, 7, 0, 0));
    });

    it("UTC default unchanged: omitting timezone matches passing 'UTC' explicitly", () => {
      const implicit = parseTimePhrase("yesterday meeting notes", NOW);
      const explicit = parseTimePhrase("yesterday meeting notes", NOW, "UTC");
      expect(implicit).toEqual(explicit);
      expect(implicit.after).toBe(Date.UTC(2026, 4, 19));
      expect(implicit.before).toBe(Date.UTC(2026, 4, 20));
    });
  });
});
