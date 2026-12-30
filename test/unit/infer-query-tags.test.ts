import { describe, it, expect, vi } from "vitest";
import { inferQueryTags, inferQueryTagSignals, namedVocabularyTags, VOCABULARY_SCAN_CHARS } from "../../src/recall/distill";
import { extractHashtags } from "../../src/text/hashtags";
import { makeTestEnv, makeTestDb } from "../helpers/make-env";

describe("inferQueryTags", () => {
  it("returns hashtags extracted from the query without hitting the DB", async () => {
    const db = makeTestDb();
    const aiRun = vi.fn();
    const dbPrepareSpy = vi.spyOn(db, "prepare");
    const env = makeTestEnv(db, { AI: { run: aiRun } as unknown as Ai });
    const tags = await inferQueryTags("what did I decide about #work today?", env);
    expect(tags).toEqual(["work"]);
    // Early return — no DB or AI call
    expect(dbPrepareSpy).not.toHaveBeenCalled();
    expect(aiRun).not.toHaveBeenCalled();
  });

  it("returns keyword-matched known tags (whole-word match, case-insensitive)", async () => {
    const db = makeTestDb();
    db.entries.push({ id: "e1", content: "Office lease note", tags: '["work","legal"]', source: "api", created_at: 1000, vector_ids: "[]", recall_count: 0, importance_score: 0 });
    const env = makeTestEnv(db);
    const tags = await inferQueryTags("what work and legal things did I decide?", env);
    expect(tags).toHaveLength(2);
    expect(tags).toEqual(expect.arrayContaining(["work", "legal"]));
  });

  it("does not call AI when keyword matches are found", async () => {
    const db = makeTestDb();
    db.entries.push({ id: "e1", content: "Note", tags: '["work"]', source: "api", created_at: 1000, vector_ids: "[]", recall_count: 0, importance_score: 0 });
    const aiRun = vi.fn();
    const env = makeTestEnv(db, { AI: { run: aiRun } as unknown as Ai });
    const tags = await inferQueryTags("work meeting notes", env);
    expect(tags).toContain("work");
    expect(aiRun).not.toHaveBeenCalled();
  });

  it("returns no inferred tags and makes no AI call when no known tag appears", async () => {
    const db = makeTestDb();
    db.entries.push({ id: "e1", content: "Note", tags: '["work","personal"]', source: "api", created_at: 1000, vector_ids: "[]", recall_count: 0, importance_score: 0 });
    const aiRun = vi.fn();
    const env = makeTestEnv(db, { AI: { run: aiRun } as unknown as Ai });
    const tags = await inferQueryTags("quarterly planning session", env);
    expect(tags).toEqual([]);
    expect(aiRun).not.toHaveBeenCalled();
  });

  it("returns empty array when DB has no entries (no vocabulary to match against)", async () => {
    const db = makeTestDb();
    const env = makeTestEnv(db);
    const tags = await inferQueryTags("quarterly planning session", env);
    expect(tags).toEqual([]);
  });

  it("does not partially match — 'networking' does not match tag 'net'", async () => {
    const db = makeTestDb();
    db.entries.push({ id: "e1", content: "Note", tags: '["net"]', source: "api", created_at: 1000, vector_ids: "[]", recall_count: 0, importance_score: 0 });
    const env = makeTestEnv(db);
    const tags = await inferQueryTags("networking event", env);
    expect(tags).not.toContain("net");
  });

  it("does not match a hyphenated compound — 'my-claude-response-thing' does not match tag 'claude-response'", async () => {
    const db = makeTestDb();
    db.entries.push({ id: "e1", content: "Note", tags: '["claude-response"]', source: "api", created_at: 1000, vector_ids: "[]", recall_count: 0, importance_score: 0 });
    const env = makeTestEnv(db);
    const tags = await inferQueryTags("my-claude-response-thing happened", env);
    expect(tags).not.toContain("claude-response");
  });

  it("matches a hyphenated tag that appears standalone in the query", async () => {
    const db = makeTestDb();
    db.entries.push({ id: "e1", content: "Note", tags: '["claude-response"]', source: "api", created_at: 1000, vector_ids: "[]", recall_count: 0, importance_score: 0 });
    const env = makeTestEnv(db);
    const tags = await inferQueryTags("what claude-response notes do I have", env);
    expect(tags).toContain("claude-response");
  });

  it("returns a hyphenated query hashtag as one tag, without adding its legacy first segment", async () => {
    const db = makeTestDb();
    db.entries.push({ id: "e1", content: "Note", tags: '["motion"]', source: "api", created_at: 1000, vector_ids: "[]", recall_count: 0, importance_score: 0 });
    const env = makeTestEnv(db);
    // The legacy `motion` spelling is matched in queryTagOverlap, not inferred here.
    expect(await inferQueryTags("ideas tagged #motion-idea", env)).toEqual(["motion-idea"]);
  });

  // Only typed hashtags may match a row's pre-4.2.1 spelling (queryTagOverlap), so recall
  // must know which tags those are.
  it("says which tags were typed as hashtags and which the vocabulary inferred", async () => {
    const db = makeTestDb();
    db.entries.push({ id: "e1", content: "Note", tags: '["motion", "ai", "ai-agents"]', source: "api", created_at: 1000, vector_ids: "[]", recall_count: 0, importance_score: 0 });
    const env = makeTestEnv(db);
    expect(await inferQueryTagSignals("ideas tagged #motion-idea", env)).toEqual({ tags: ["motion-idea"], typed: ["motion-idea"] });
    expect(await inferQueryTagSignals("notes about ai-agents", env)).toEqual({ tags: ["ai-agents"], typed: [] });
    expect(await inferQueryTags("notes about ai-agents", env)).toEqual(["ai-agents"]);
  });

  describe("vocabulary fallback respects hashtag boundaries", () => {
    const envWith = (tags: string[]) => {
      const db = makeTestDb();
      db.entries.push({ id: "e1", content: "Note", tags: JSON.stringify(tags), source: "api", created_at: 1000, vector_ids: "[]", recall_count: 0, importance_score: 0 });
      return makeTestEnv(db);
    };

    it("does not infer a tag from a # glued to a word", async () => {
      expect(await inferQueryTags("what about foo#bar", envWith(["bar"]))).toEqual([]);
    });

    it("does not infer a tag from a URL fragment", async () => {
      const env = envWith(["intro", "top"]);
      expect(await inferQueryTags("see https://a/guide#intro", env)).toEqual([]);
      expect(await inferQueryTags("see /page/#top", env)).toEqual([]);
    });

    // The fallback must never read a tag out of a `#` that hashtag extraction refuses.
    // Whether extraction itself refuses each of these characters is src/text/hashtags.ts's
    // contract, so this asserts agreement with it rather than pinning that set here.
    for (const ch of ["/", "-", "?", "=", ".", ":", "%", "+", "~", "@", "&"]) {
      it(`agrees with hashtag extraction about a # that follows ${JSON.stringify(ch)}`, async () => {
        const query = `x${ch}#bar`;
        const tags = await inferQueryTags(query, envWith(["bar"]));
        expect(tags).toEqual(extractHashtags(query).hashtags.includes("bar") ? ["bar"] : []);
      });
    }

    it("still infers the same word written as plain language elsewhere in the query", async () => {
      expect(await inferQueryTags("bar notes, not foo#bar", envWith(["bar"]))).toEqual(["bar"]);
    });

    it("does not join the words either side of a blanked fragment", async () => {
      expect(await inferQueryTags("guide#x intro", envWith(["intro"]))).toEqual(["intro"]);
    });

    it("still infers a known tag written with a # that is not an ASCII hashtag (as before 4.2.1)", async () => {
      const env = envWith(["東京", "c#"]);
      expect(await inferQueryTags("#東京", env)).toEqual(["東京"]);
      expect(await inferQueryTags("C#", env)).toEqual(["c#"]);
      expect((await inferQueryTags("notes on C# and #東京 trips", env)).sort()).toEqual(["c#", "東京"]);
    });

    it("blanks the whole rest of a URL fragment's run, compound fragments included", async () => {
      const env = envWith(["team", "plan", "x", "intro", "hello"]);
      expect(await inferQueryTags("see https://host/#/team/plan", env)).toEqual([]);
      expect(await inferQueryTags("see https://host/#x/plan", env)).toEqual([]);
      expect(await inferQueryTags("see https://host/app#!/team?plan=1", env)).toEqual([]);
      // `,` is a legal fragment character: the run after the `#` is all fragment.
      expect(await inferQueryTags("see https://a/guide#intro,hello", env)).toEqual([]);
      // Only that run: the next word is language again.
      expect(await inferQueryTags("https://host/#/team plan", env)).toEqual(["plan"]);
    });

    it("leaves a # that does not follow a glued URL-ish character, or has no word after it", async () => {
      expect(await inferQueryTags("[intro](#anchor),hello", envWith(["hello"]))).toEqual(["hello"]);
      const env = envWith(["c#", "東京"]);
      expect(await inferQueryTags("C#.", env)).toEqual(["c#"]);
      expect(await inferQueryTags("x#東京", env)).toEqual(["東京"]);
    });

    it("does not infer a tag from a # glued to a ;", async () => {
      expect(await inferQueryTags("https://example.com/a;#setup", envWith(["setup"]))).toEqual([]);
    });

    // Tags that contain `#` stay visible to the fallback, wherever they sit in a run.
    it("still infers c#, f# and .net when punctuation or CJK text follows the #", async () => {
      const env = envWith(["c#", "f#", ".net", "notes", "東京", "generics"]);
      expect((await inferQueryTags("C#/.NET stack notes", env)).sort()).toEqual([".net", "c#", "notes"]);
      expect((await inferQueryTags("C#'s generics", env)).sort()).toEqual(["c#", "generics"]);
      expect((await inferQueryTags("c#,f# comparison", env)).sort()).toEqual(["c#", "f#"]);
      expect((await inferQueryTags("東京のc#とf#の比較", env)).sort()).toEqual(["c#", "f#", "東京"]);
      expect((await inferQueryTags("c#東京", env)).sort()).toEqual(["c#", "東京"]);
    });

    it("blanks only the identifier tail after a # glued to a word, never the # or what follows it", async () => {
      const env = envWith(["bar", "c#", "baz", "notes"]);
      expect(await inferQueryTags("foo#bar,notes", env)).toEqual(["notes"]);
      expect(await inferQueryTags("foo#bar-baz", env)).toEqual([]);
      // `c#bar` does not name `c#` (a word follows), exactly as without the blanking.
      expect(await inferQueryTags("c#bar", env)).toEqual([]);
    });

    /**
     * Outside URLs and glued `x#word` references, the fallback infers exactly what
     * origin/main's did. The oracle is origin/main's inferQueryTags vocabulary rule
     * (`git show origin/main:src/recall/distill.ts`): every known topic tag found with
     * `(?<![\w-])tag(?![\w-])` in the lowercased query, in vocabulary order.
     */
    it("matches origin/main's vocabulary rule for random queries without URLs or glued x#word", async () => {
      const known = ["c#", "f#", ".net", "notes", "work", "ai-agents", "ai", "plan", "東京", "大阪", "x", "s", "net", "generics"];
      const env = envWith(known);
      const { getTagVocabulary } = await import("../../src/tags/vocabulary");
      const { isTopicTag } = await import("../../src/compression/eligibility");
      const vocabulary = (await getTagVocabulary(env)).filter(t => isTopicTag(t));
      const mainRule = (query: string) => {
        const lowerQuery = query.toLowerCase();
        return vocabulary.filter(t => new RegExp(`(?<![\\w-])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i").test(lowerQuery));
      };
      const tokens = ["notes", "stack", "about", "plan", "Work", "generics", "ai-agents", "ai", "x", "comparison", "東京", "の", "比較", "大阪", "c#", "f#", "C#", "F#", ".net", ".NET", "s", "net"];
      const seps = [" ", " ", "", "", "/", ",", "'", ".", ", ", "の"];
      let seed = 0xc0ffee;
      const rand = (n: number) => { seed = (seed * 1103515245 + 12345) >>> 0; return (seed >>> 8) % n; };
      let checked = 0;
      for (let i = 0; i < 3000; i++) {
        let query = tokens[rand(tokens.length)];
        for (let k = rand(7); k > 0; k--) {
          const next = tokens[rand(tokens.length)];
          let sep = seps[rand(seps.length)];
          // A `#` glued to a following ASCII word is a reference (`c#x`), not language: excluded.
          if (query.endsWith("#") && sep === "" && /^[\w-]/.test(next)) sep = " ";
          query += sep + next;
        }
        if (extractHashtags(query).hashtags.length) continue; // the typed-hashtag path, not the fallback
        checked++;
        expect(await inferQueryTags(query, env), query).toEqual(mainRule(query));
      }
      expect(checked).toBeGreaterThan(2500);
    });
  });

  describe("vocabulary fallback cost and cap", () => {
    it(`reads only the first ${VOCABULARY_SCAN_CHARS} characters, never a token cut in half`, async () => {
      const db = makeTestDb();
      db.entries.push({ id: "e1", content: "Note", tags: JSON.stringify(["early", "late", "net"]), source: "api", created_at: 1000, vector_ids: "[]", recall_count: 0, importance_score: 0 });
      const env = makeTestEnv(db);
      // `networking` straddles the cap: `net` must not be read out of its head.
      const query = "early " + "x ".repeat((VOCABULARY_SCAN_CHARS - 10) / 2) + " networking late";
      expect(query.indexOf("networking")).toBe(VOCABULARY_SCAN_CHARS - 3);
      expect(await inferQueryTags(query, env)).toEqual(["early"]);
    });

    it("stays fast on a 128 KB query against a 1,024-tag vocabulary", async () => {
      const tags = Array.from({ length: 1024 }, (_, i) => (i % 4 === 0 ? `t${i}:x` : `tag-${i}`));
      const db = makeTestDb();
      db.entries.push({ id: "e1", content: "Note", tags: JSON.stringify(tags), source: "api", created_at: 1000, vector_ids: "[]", recall_count: 0, importance_score: 0 });
      const env = makeTestEnv(db);
      const query = "tag-1 t4:x " + "lorem ipsum tag-9999 ".repeat(128 * 1024 / 21);
      await inferQueryTags(query, env); // warm the vocabulary cache
      const t = performance.now();
      const got = await inferQueryTags(query, env);
      expect(performance.now() - t).toBeLessThan(50);
      expect(got).toEqual(expect.arrayContaining(["tag-1", "t4:x"]));
    });

    // The Set lookup must agree with the per-tag (?<![\w-])tag(?![\w-]) regex it replaced.
    it("matches exactly what the per-tag boundary regex matches", async () => {
      const tags = ["work", "Work-Plan", "a_b", "plan", "net", "x-", "-y", "c#", "status:x", "東京", "café", "2026"];
      const queries = ["work-plan and plan", "a_b-c net", "x- and -y", "-y-", "c# status:x 東京で", "café", "the 2026 net-work", "WORK"];
      const db = makeTestDb();
      db.entries.push({ id: "e1", content: "Note", tags: JSON.stringify(tags), source: "api", created_at: 1000, vector_ids: "[]", recall_count: 0, importance_score: 0 });
      const env = makeTestEnv(db);
      const { getTagVocabulary } = await import("../../src/tags/vocabulary");
      const { isTopicTag } = await import("../../src/compression/eligibility");
      const known = (await getTagVocabulary(env)).filter(t => isTopicTag(t));
      for (const q of queries) {
        const lower = q.toLowerCase();
        const expected = known.filter(t => new RegExp(`(?<![\\w-])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i").test(lower));
        expect(await inferQueryTags(q, env), q).toEqual(expected);
      }
    });
  });

  describe("namedVocabularyTags", () => {
    const viaRegex = (lower: string, tags: string[]) =>
      tags.filter(t => new RegExp(`(?<![\\w-])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i").test(lower));

    // The single-pass lookup must agree with the per-tag regex it replaced, for every kind of
    // tag it handles (word, printable-ASCII punctuated, anything else) and every boundary.
    it("matches exactly what the per-tag boundary regex matches (randomized)", () => {
      let seed = 0x5eed;
      const rand = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 8) % n;
      const alphabet = ["a", "b", "A", "B", "1", "_", "-", ":", "#", ".", "+", " ", "/", "é", "東", "K", "İ", "ſ", "\u212a", "(", "*", "?"];
      const pick = (len: number) => Array.from({ length: len }, () => alphabet[rand(alphabet.length)]).join("");
      for (let round = 0; round < 400; round++) {
        const tags = Array.from({ length: 1 + rand(40) }, () => pick(1 + rand(5))).filter(t => t.trim());
        for (let q = 0; q < 10; q++) {
          const lower = pick(rand(40)).toLowerCase();
          expect(namedVocabularyTags(lower, tags), JSON.stringify({ lower, tags })).toEqual(viaRegex(lower, tags));
        }
      }
    });

    it("folds punctuated ASCII tags into the single pass: 1,024 of them, cold, under 50 ms", () => {
      const tags = Array.from({ length: 1024 }, (_, i) => `t${i}:x`);
      const lower = ("t4:x t5:xy " + "lorem t9:x9 ipsum ".repeat(300)).slice(0, VOCABULARY_SCAN_CHARS);
      const t = performance.now();
      const got = namedVocabularyTags(lower, tags);
      expect(performance.now() - t).toBeLessThan(50);
      expect(got).toEqual(["t4:x"]);
      expect(got).toEqual(viaRegex(lower, tags));
    });
  });

  describe("never infers a Worker-owned marker", () => {
    const markers = ["owed-to-me", "rolled-up", "conflict-held", "user-edited", "synthesized", "auto-insight", "retracted-source", "digest-retired", "status:canonical", "kind:episodic"];

    it("from the vocabulary fallback, even when rows carry them and the query names them", async () => {
      const db = makeTestDb();
      db.entries.push({ id: "e1", content: "Note", tags: JSON.stringify([...markers, "work"]), source: "api", created_at: 1000, vector_ids: "[]", recall_count: 0, importance_score: 0 });
      const env = makeTestEnv(db);
      const tags = await inferQueryTags(`work ${markers.join(" ")}`, env);
      expect(tags).toEqual(["work"]);
    });

    it("from a query hashtag", async () => {
      const env = makeTestEnv(makeTestDb());
      expect(await inferQueryTags("Priya #owed-to-me the slides", env)).toEqual([]);
      expect(await inferQueryTags("#rolled-up #synthesized", env)).toEqual([]);
    });
  });
});
