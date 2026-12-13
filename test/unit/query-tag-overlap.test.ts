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

function boosts(queryTags: string[], rows: Record<string, string[]>) {
  const traced = rerankWithTimeDecayTraced(Object.entries(rows).map(([id, tags]) => m(id, tags)), new Map(), new Map(), queryTags, new Map(), new Map(), new Map(), DEFAULTS);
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
    expect(queryTagOverlap(["motion"], ["motion-idea"])).toBe(1);
    expect(queryTagOverlap(["motion-idea"], ["motion-idea"])).toBe(1);
  });

  it("counts one intent once when the row carries both spellings", () => {
    expect(queryTagOverlap(["motion", "motion-idea"], ["motion-idea"])).toBe(1);
  });

  it("does not double-count when the query names the legacy tag outright too", () => {
    expect(queryTagOverlap(["motion"], ["motion", "motion-idea"])).toBe(1);
    expect(queryTagOverlap(["motion", "motion-idea"], ["motion", "motion-idea"])).toBe(2);
  });

  it("counts a legacy row tag once however many hyphenated query tags alias to it", () => {
    expect(queryTagOverlap(["motion"], ["motion-idea", "motion-art"])).toBe(1);
    expect(queryTagOverlap(["motion", "motion-art"], ["motion-idea", "motion-art"])).toBe(1);
    expect(queryTagOverlap(["motion", "follow"], ["motion-idea", "motion-art", "follow-up"])).toBe(2);
    expect(queryTagOverlap(["motion"], ["motion-idea", "motion-art", "motion"])).toBe(1);
  });

  it("does not alias the other way: an unhyphenated query tag does not match a hyphenated row tag", () => {
    expect(queryTagOverlap(["motion-idea"], ["motion"])).toBe(0);
  });

  it("is the plain entry-side count with no hyphenated query tag", () => {
    expect(queryTagOverlap(["work", "legal", "x"], ["work", "legal"])).toBe(2);
    expect(queryTagOverlap(["work"], [])).toBe(0);
    expect(queryTagOverlap([], ["work"])).toBe(0);
    expect(queryTagOverlap(["work"], ["work", "work"])).toBe(1);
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
