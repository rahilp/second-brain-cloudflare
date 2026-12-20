/**
 * Before 4.2.1 a captured `#motion-idea` became the tag `motion`; from 4.2.1 it is
 * `motion-idea`. A query `#motion-idea` must still boost the old rows, without
 * double-counting rows that carry both spellings or diluting the new ones.
 */
import { describe, it, expect } from "vitest";
import { legacyHashtagAlias, queryTagOverlap, rerankWithTimeDecayTraced, type VectorizeMatch } from "../../src/recall/math";
import { DEFAULTS } from "../../src/config";

const NOW = Date.now();
const m = (id: string, tags: string[]): VectorizeMatch =>
  ({ id, score: 1, metadata: { parentId: id, created_at: NOW, tags } }) as VectorizeMatch;

/** Overlap for query tags the person typed as #hashtags: the only ones the legacy alias applies to. */
const typedOverlap = (tags: string[], queryTags: string[]) => queryTagOverlap(tags, queryTags, queryTags);

/** Tag boosts per row; `typedHashtags` defaults to all the query tags (a typed `#motion-idea` query). */
function boosts(queryTags: string[], rows: Record<string, string[]>, typedHashtags: string[] = queryTags) {
  const traced = rerankWithTimeDecayTraced(Object.entries(rows).map(([id, tags]) => m(id, tags)), new Map(), new Map(), queryTags, new Map(), new Map(), new Map(), DEFAULTS, { typedHashtags });
  return Object.fromEntries(traced.map(t => [t.match.id, t.multipliers.tag_boost]));
}

describe("legacyHashtagAlias", () => {
  it("is the first hyphen segment", () => {
    expect(legacyHashtagAlias("motion-idea")).toBe("motion");
    expect(legacyHashtagAlias("follow-up-later")).toBe("follow");
  });

  it("is null for an unhyphenated tag or a segment capture could never have minted", () => {
    expect(legacyHashtagAlias("motion")).toBeNull();
    expect(legacyHashtagAlias("2026-q1")).toBeNull();
    expect(legacyHashtagAlias("kind:x-y")).toBeNull();
  });
});

describe("queryTagOverlap", () => {
  it("counts a legacy-spelled row as matching the hyphenated query tag", () => {
    expect(typedOverlap(["motion"], ["motion-idea"])).toBe(1);
    expect(typedOverlap(["motion-idea"], ["motion-idea"])).toBe(1);
  });

  it("counts one intent once when the row carries both spellings", () => {
    expect(typedOverlap(["motion", "motion-idea"], ["motion-idea"])).toBe(1);
  });

  it("does not double-count when the query names the legacy tag outright too", () => {
    expect(typedOverlap(["motion"], ["motion", "motion-idea"])).toBe(1);
    expect(typedOverlap(["motion", "motion-idea"], ["motion", "motion-idea"])).toBe(2);
  });

  it("counts a legacy row tag once however many hyphenated query tags alias to it", () => {
    expect(typedOverlap(["motion"], ["motion-idea", "motion-art"])).toBe(1);
    expect(typedOverlap(["motion", "motion-art"], ["motion-idea", "motion-art"])).toBe(1);
    expect(typedOverlap(["motion", "follow"], ["motion-idea", "motion-art", "follow-up"])).toBe(2);
    expect(typedOverlap(["motion"], ["motion-idea", "motion-art", "motion"])).toBe(1);
  });

  it("does not alias the other way: an unhyphenated query tag does not match a hyphenated row tag", () => {
    expect(typedOverlap(["motion-idea"], ["motion"])).toBe(0);
  });

  it("is the plain entry-side count with no hyphenated query tag", () => {
    expect(typedOverlap(["work", "legal", "x"], ["work", "legal"])).toBe(2);
    expect(typedOverlap(["work"], [])).toBe(0);
    expect(typedOverlap([], ["work"])).toBe(0);
    expect(typedOverlap(["work"], ["work", "work"])).toBe(1);
  });
});

describe("tag boost for a hyphenated query hashtag", () => {
  it("boosts legacy, new and both-spelling rows by one step each, and an unrelated row not at all", () => {
    const b = boosts(["motion-idea"], { legacy: ["motion"], current: ["motion-idea"], both: ["motion", "motion-idea"], other: ["cooking"] });
    const oneStep = 1 + DEFAULTS.TAG_BOOST_STEP;
    expect(b.legacy).toBeCloseTo(oneStep);
    expect(b.current).toBeCloseTo(oneStep);
    expect(b.both).toBeCloseTo(oneStep);
    expect(b.other).toBe(1);
  });

  it("gives a legacy row one step, not one per hyphenated query tag sharing its head", () => {
    const b = boosts(["motion-idea", "motion-art"], { legacy: ["motion"], both: ["motion-idea", "motion-art"] });
    expect(b.legacy).toBeCloseTo(1 + DEFAULTS.TAG_BOOST_STEP);
    expect(b.both).toBeCloseTo(Math.min(DEFAULTS.TAG_BOOST_MAX, 1 + 2 * DEFAULTS.TAG_BOOST_STEP));
  });
});

/**
 * The alias exists for typed `#hashtags` only: only a typed `#motion-idea` was ever captured
 * as `motion`. A hyphenated tag the vocabulary fallback found in plain words (`notes about
 * ai-agents`) has no legacy spelling, so it must boost exactly what origin/main boosted.
 */
describe("legacy alias applies only to typed hashtags", () => {
  it("does not alias a vocabulary-inferred tag", () => {
    for (const [legacy, tag] of [["ai", "ai-agents"], ["project", "project-alpha"], ["follow", "follow-up"], ["e", "e-mail"], ["motion", "motion-idea"]]) {
      expect(queryTagOverlap([legacy], [tag]), tag).toBe(0);
      expect(queryTagOverlap([legacy], [tag], []), tag).toBe(0);
      expect(queryTagOverlap([tag], [tag]), tag).toBe(1);
    }
  });

  it("aliases only the typed ones when typed and untyped tags are mixed", () => {
    expect(queryTagOverlap(["motion", "ai"], ["motion-idea", "ai-agents"], ["motion-idea"])).toBe(1);
  });

  it("boosts a typed #motion-idea's legacy row one step, and a vocabulary ai-agents' `ai` row not at all", () => {
    const typed = boosts(["motion-idea"], { legacy: ["motion"], current: ["motion-idea"] }, ["motion-idea"]);
    expect(typed.legacy).toBeCloseTo(1 + DEFAULTS.TAG_BOOST_STEP);
    expect(typed.current).toBeCloseTo(1 + DEFAULTS.TAG_BOOST_STEP);
    const inferred = boosts(["ai-agents"], { legacy: ["ai"], current: ["ai-agents"] }, []);
    expect(inferred.legacy).toBe(1);
    expect(inferred.current).toBeCloseTo(1 + DEFAULTS.TAG_BOOST_STEP);
  });

  // origin/main's boost: `tags.filter(t => queryTags.includes(t)).length` steps, capped.
  it("ranks exactly as origin/main for random queries with no typed hashtag", () => {
    let seed = 0x5eed;
    const rand = (n: number) => { seed = (seed * 1103515245 + 12345) >>> 0; return (seed >>> 8) % n; };
    const pool = ["ai", "ai-agents", "ai-agents-x", "project", "project-alpha", "follow", "follow-up", "e", "e-mail", "motion", "motion-idea", "work", "2026", "2026-q1", "c#", "x-y-z", "x"];
    const pick = (k: number) => [...new Set(Array.from({ length: k }, () => pool[rand(pool.length)]))];
    const mainBoost = (tags: string[], q: string[]) => {
      const overlap = q.length ? tags.filter(t => q.includes(t)).length : 0;
      return overlap ? Math.min(DEFAULTS.TAG_BOOST_MAX, 1 + overlap * DEFAULTS.TAG_BOOST_STEP) : 1;
    };
    for (let i = 0; i < 2000; i++) {
      const q = pick(rand(4));
      const rows = Array.from({ length: 6 }, (_, r) => ({ id: `r${r}`, tags: pick(rand(5)), score: (rand(1000) + 1) / 1000 }));
      for (const row of rows) expect(queryTagOverlap(row.tags, q), JSON.stringify({ q, row })).toBe(row.tags.filter(t => q.includes(t)).length);
      const matches = rows.map(row => ({ ...m(row.id, row.tags), score: row.score }));
      const traced = rerankWithTimeDecayTraced(matches, new Map(), new Map(), q, new Map(), new Map(), new Map(), DEFAULTS, {});
      for (const t of traced) {
        const row = rows.find(r => r.id === t.match.id)!;
        expect(t.multipliers.tag_boost, JSON.stringify({ q, row })).toBeCloseTo(mainBoost(row.tags, q), 12);
      }
      const expectedOrder = [...rows].sort((a, b) => b.score * mainBoost(b.tags, q) - a.score * mainBoost(a.tags, q)).map(r => r.id);
      const ties = new Set(rows.map(r => r.score * mainBoost(r.tags, q))).size !== rows.length;
      if (!ties) expect(traced.map(t => t.match.id), JSON.stringify({ q, rows })).toEqual(expectedOrder);
    }
  });
});
