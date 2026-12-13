import { describe, it, expect, vi } from "vitest";
import { inferQueryTags } from "../../src/recall/distill";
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
  });

  describe("never infers a Worker-owned marker", () => {
    const markers = ["owed-to-me", "rolled-up", "conflict-held", "user-edited", "synthesized", "auto-insight", "retracted-source", "status:canonical", "kind:episodic"];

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
