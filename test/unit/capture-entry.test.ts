import { describe, it, expect, vi, beforeEach } from "vitest";
import { captureEntry } from "../../src/capture/entry";
import { makeTestDb, makeTestEnv, makeVectorizeMock } from "../helpers/make-env";
import type { Env } from "../../src/env";
import { D1Mock } from "../helpers/d1-mock";

function makeCtx() {
  const pending: Promise<any>[] = [];
  return {
    ctx: { waitUntil: (p: Promise<any>) => pending.push(p) } as any as ExecutionContext,
    drain: () => Promise.allSettled(pending),
  };
}

function makeContradictionAI(response: string) {
  return {
    run: vi.fn().mockImplementation(async (model: string) => {
      if (model === "@cf/baai/bge-small-en-v1.5")
        return { data: [new Array(384).fill(0.1)] };
      return new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(`data: {"response":${JSON.stringify(response)}}\n\n`));
          c.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
          c.close();
        },
      });
    }),
  } as unknown as Ai;
}

describe("captureEntry()", () => {
  let db: D1Mock;
  let env: Env;

  beforeEach(() => {
    db = makeTestDb();
    env = makeTestEnv(db);
  });

  // ── Happy path ──────────────────────────────────────────────────────────────

  it("stores a plain entry and returns status=stored with a UUID id", async () => {
    const { ctx } = makeCtx();
    const result = await captureEntry("My first memory", [], "api", env, ctx);
    expect(result.status).toBe("stored");
    if (result.status !== "stored") return;
    expect(result.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(db.entries).toHaveLength(1);
    expect(db.entries[0].content).toBe("My first memory");
    expect(db.entries[0].source).toBe("api");
  });

  it("uses the provided source value", async () => {
    const { ctx } = makeCtx();
    await captureEntry("Memory from claude", [], "claude", env, ctx);
    expect(db.entries[0].source).toBe("claude");
  });

  // ── Hashtag extraction ──────────────────────────────────────────────────────

  it("strips hashtags from content and stores them as tags", async () => {
    const { ctx } = makeCtx();
    const result = await captureEntry("went for a run #health #fitness", [], "api", env, ctx);
    expect(result.status).toBe("stored");
    expect(db.entries[0].content).toBe("went for a run");
    const tags = JSON.parse(db.entries[0].tags);
    expect(tags).toContain("health");
    expect(tags).toContain("fitness");
  });

  it("merges explicit tags with hashtag tags and deduplicates case-insensitively", async () => {
    const { ctx } = makeCtx();
    await captureEntry("note #health", ["Health", "fitness"], "api", env, ctx);
    const tags: string[] = JSON.parse(db.entries[0].tags);
    expect(tags.filter(t => t === "health")).toHaveLength(1);
    expect(tags).toContain("fitness");
  });

  it("falls back to raw content when input is only hashtags", async () => {
    const { ctx } = makeCtx();
    await captureEntry("#task", [], "api", env, ctx);
    expect(db.entries[0].content).toBe("#task");
    const tags = JSON.parse(db.entries[0].tags);
    expect(tags).toContain("task");
  });

  it("trims leading/trailing whitespace before storing", async () => {
    const { ctx } = makeCtx();
    await captureEntry("  padded note  ", [], "api", env, ctx);
    expect(db.entries[0].content).toBe("padded note");
  });

  // ── Duplicate: blocked ──────────────────────────────────────────────────────

  it("returns status=blocked and does not insert when similarity >= 0.95", async () => {
    // The verdict only counts a match whose row the writer's workspace holds.
    db.entries.push({ id: "existing", content: "Duplicate content", tags: "[]", source: "api", created_at: Date.now(), vector_ids: '["existing"]', recall_count: 0, importance_score: 0 });
    env = makeTestEnv(db, {
      VECTORIZE: makeVectorizeMock({
        query: vi.fn().mockResolvedValue({
          matches: [{ id: "existing", score: 0.97, metadata: { parentId: "existing" } }],
        }),
      }),
    });
    const { ctx } = makeCtx();
    const result = await captureEntry("Duplicate content", [], "api", env, ctx);
    expect(result.status).toBe("blocked");
    if (result.status !== "blocked") return;
    expect(result.matchId).toBe("existing");
    expect(result.score).toBeCloseTo(0.97);
    expect(db.entries.map((e: any) => e.id)).toEqual(["existing"]);
  });

  it("does not call ctx.waitUntil when blocked (no scoring needed)", async () => {
    // The verdict only counts a match whose row the writer's workspace holds.
    db.entries.push({ id: "existing", content: "Duplicate content", tags: "[]", source: "api", created_at: Date.now(), vector_ids: '["existing"]', recall_count: 0, importance_score: 0 });
    env = makeTestEnv(db, {
      VECTORIZE: makeVectorizeMock({
        query: vi.fn().mockResolvedValue({
          matches: [{ id: "existing", score: 0.97, metadata: { parentId: "existing" } }],
        }),
      }),
    });
    const pending: Promise<any>[] = [];
    const ctx = { waitUntil: (p: Promise<any>) => pending.push(p) } as any as ExecutionContext;
    await captureEntry("Duplicate content", [], "api", env, ctx);
    expect(pending).toHaveLength(0);
  });

  // ── Duplicate: flagged ──────────────────────────────────────────────────────

  it("returns status=flagged, stores entry, and adds duplicate-candidate tag", async () => {
    // The verdict only counts a match whose row the writer's workspace holds.
    db.entries.push({ id: "near", content: "Similar note here", tags: "[]", source: "api", created_at: Date.now(), vector_ids: '["near"]', recall_count: 0, importance_score: 0 });
    env = makeTestEnv(db, {
      VECTORIZE: makeVectorizeMock({
        query: vi.fn().mockResolvedValue({
          matches: [{ id: "near", score: 0.88, metadata: { parentId: "near" } }],
        }),
      }),
    });
    const { ctx } = makeCtx();
    const result = await captureEntry("Similar note", [], "api", env, ctx);
    expect(result.status).toBe("flagged");
    if (result.status !== "flagged") return;
    expect(result.matchId).toBe("near");
    expect(db.entries).toHaveLength(2);
    const tags: string[] = JSON.parse(db.entries[1].tags);
    expect(tags).toContain("duplicate-candidate");
  });

  // ── Contradiction ───────────────────────────────────────────────────────────

  // T-0089.2.1: "returns status=contradiction, stores new entry, and keeps the conflicting entry" moved to test/integration/supersede.test.ts, on real SQLite: a contradiction
  // now supersedes (one batch the hand-written D1 mock cannot run) instead of deprecating.

  it("returns status=contradiction_protected when conflicting entry is canonical — keeps canonical, demotes new to draft", async () => {
    db.entries.push({
      id: "canonical-entry",
      content: "I live in NYC",
      tags: '["status:canonical"]',
      source: "api",
      created_at: Date.now(),
      vector_ids: '["canonical-vec-1"]',
      recall_count: 0,
      importance_score: 0,
    });

    const deleteByIdsMock = vi.fn().mockResolvedValue({ mutationId: "m" });
    env = makeTestEnv(db, {
      VECTORIZE: makeVectorizeMock({
        query: vi.fn().mockResolvedValue({
          matches: [{ id: "canonical-entry", score: 0.72, metadata: { parentId: "canonical-entry" } }],
        }),
        deleteByIds: deleteByIdsMock,
      }),
      AI: makeContradictionAI('{"contradicts": true, "conflicting_id": "canonical-entry", "reason": "different city"}'),
    });

    const { ctx } = makeCtx();
    const result = await captureEntry("I moved to LA", [], "api", env, ctx);

    expect(result.status).toBe("contradiction_protected");
    if (result.status !== "contradiction_protected") return;
    expect(result.id).toBeDefined();
    expect(result.canonicalId).toBe("canonical-entry");
    expect(result.entryStatus).toBe("draft");
    expect(result.reason).toBe("different city");

    // Canonical entry is UNCHANGED
    const canonicalRow = db.entries.find(e => e.id === "canonical-entry");
    expect(canonicalRow).toBeDefined();
    const canonicalTags: string[] = JSON.parse(canonicalRow!.tags);
    expect(canonicalTags).toContain("status:canonical");
    expect(canonicalRow!.vector_ids).toBe('["canonical-vec-1"]');
    // deleteByIds NOT called on canonical vectors
    expect(deleteByIdsMock).not.toHaveBeenCalled();

    // New entry stored as draft
    const newRow = db.entries.find(e => e.id === result.id);
    expect(newRow).toBeDefined();
    const newTags: string[] = JSON.parse(newRow!.tags);
    expect(newTags).toContain("status:draft");
    expect(newTags).not.toContain("contradiction-resolved");
    // Canonical incumbent survived (win); new draft entry recorded the loss.
    expect(canonicalRow!.contradiction_wins).toBe(1);
    expect(newRow!.contradiction_losses).toBe(1);
  });

  // T-0089.2.1: "adds contradiction-resolved tag when contradiction detected" moved to test/integration/supersede.test.ts, on real SQLite: a contradiction
  // now supersedes (one batch the hand-written D1 mock cannot run) instead of deprecating.

  // ── Smart merge: replace ────────────────────────────────────────────────────

  it("replace: updates existing entry content, does NOT insert a new entry", async () => {
    db.entries.push({
      id: "existing", content: "I use VSCode", tags: '["work"]', source: "api",
      created_at: Date.now(), vector_ids: '["existing"]', recall_count: 0, importance_score: 3,
    });
    env = makeTestEnv(db, {
      VECTORIZE: makeVectorizeMock({
        query: vi.fn().mockResolvedValue({
          matches: [{ id: "existing", score: 0.88, metadata: { parentId: "existing" } }],
        }),
      }),
      AI: makeContradictionAI('{"action":"replace","target_id":"existing"}'),
    });
    const { ctx } = makeCtx();
    const result = await captureEntry("I switched to Cursor", [], "api", env, ctx);
    expect(result.status).toBe("replaced");
    if (result.status !== "replaced") return;
    expect(result.id).toBe("existing");
    // No new entry — only the existing one remains
    expect(db.entries).toHaveLength(1);
    expect(db.entries[0].content).toBe("I switched to Cursor");
  });

  it.each([
    ["replace", '{"action":"replace","target_id":"existing"}'],
    ["merge", '{"action":"merge","target_id":"existing","merged_content":"Combined system and user text"}'],
  ])("systemWrite: a %s decision never touches the existing row — the newcomer is stored flagged", async (_action, decision) => {
    const userRow = {
      id: "existing", content: "I use VSCode", tags: '["work"]', source: "api",
      created_at: Date.now(), vector_ids: '["existing"]', recall_count: 0, importance_score: 3,
    };
    db.entries.push({ ...userRow });
    env = makeTestEnv(db, {
      VECTORIZE: makeVectorizeMock({
        query: vi.fn().mockResolvedValue({
          matches: [{ id: "existing", score: 0.88, metadata: { parentId: "existing" } }],
        }),
      }),
      AI: makeContradictionAI(decision),
    });
    const { ctx } = makeCtx();
    const result = await captureEntry("I switched to Cursor", [], "system", env, ctx, undefined, undefined, undefined, { systemWrite: "digest", channel: "system:digest" });
    expect(result.status).toBe("flagged");
    expect(db.entries).toHaveLength(2);
    expect(db.entries.find(e => e.id === "existing")).toEqual(userRow);
    const fresh = db.entries.find(e => e.id !== "existing")!;
    expect(fresh.content).toBe("I switched to Cursor");
    expect(JSON.parse(fresh.tags)).toContain("duplicate-candidate");
  });

  // D2 (T-0089.4.6, 16-t3-t4-trust-spec.md Lane D) moved to
  // test/unit/capture-entry-system-contradiction.test.ts: the third case (a
  // system job deprecating its own row) exercises a compare-and-set UPDATE
  // that D1Mock does not model, so all three need real SQLite.

  it("replace: deletes old vectors after re-embedding", async () => {
    db.entries.push({
      id: "existing", content: "I use VSCode", tags: "[]", source: "api",
      created_at: Date.now(), vector_ids: '["existing","existing-chunk-1"]', recall_count: 0, importance_score: 0,
    });
    const deleteByIdsMock = vi.fn().mockResolvedValue({ mutationId: "m" });
    env = makeTestEnv(db, {
      VECTORIZE: makeVectorizeMock({
        query: vi.fn().mockResolvedValue({
          matches: [{ id: "existing", score: 0.88, metadata: { parentId: "existing" } }],
        }),
        deleteByIds: deleteByIdsMock,
      }),
      AI: makeContradictionAI('{"action":"replace","target_id":"existing"}'),
    });
    const { ctx } = makeCtx();
    await captureEntry("I switched to Cursor", [], "api", env, ctx);
    // Only the stale chunk is deleted; the reused "existing" vector survives.
    // Per-upload vector ids (T-0089.1.1): the re-embed never reuses an old id, so every old one is retired.
    expect(deleteByIdsMock).toHaveBeenCalledWith(["existing", "existing-chunk-1"]);
  });

  it("replace: falls through to normal insert when target not found in DB", async () => {
    // Vectorize returns a match but D1 has no corresponding entry
    env = makeTestEnv(db, {
      VECTORIZE: makeVectorizeMock({
        query: vi.fn().mockResolvedValue({
          matches: [{ id: "ghost-id", score: 0.88, metadata: { parentId: "ghost-id" } }],
        }),
      }),
      AI: makeContradictionAI('{"action":"replace","target_id":"ghost-id"}'),
    });
    const { ctx } = makeCtx();
    const result = await captureEntry("I switched to Cursor", [], "api", env, ctx);
    // A vector with no row behind it is no duplicate: stored as new, nothing flagged.
    expect(result.status).toBe("stored");
    expect(db.entries).toHaveLength(1);
    expect(JSON.parse(db.entries[0].tags)).not.toContain("duplicate-candidate");
  });

  // ── Smart merge: merge ──────────────────────────────────────────────────────

  it("merge: updates existing entry with merged_content, does NOT insert a new entry", async () => {
    db.entries.push({
      id: "existing", content: "I prefer dark mode", tags: '["personal"]', source: "api",
      created_at: Date.now(), vector_ids: '["existing"]', recall_count: 0, importance_score: 2,
    });
    env = makeTestEnv(db, {
      VECTORIZE: makeVectorizeMock({
        query: vi.fn().mockResolvedValue({
          matches: [{ id: "existing", score: 0.88, metadata: { parentId: "existing" } }],
        }),
      }),
      AI: makeContradictionAI('{"action":"merge","target_id":"existing","merged_content":"I prefer dark mode in all apps, especially at night"}'),
    });
    const { ctx } = makeCtx();
    const result = await captureEntry("I like dark mode especially at night", [], "api", env, ctx);
    expect(result.status).toBe("merged");
    if (result.status !== "merged") return;
    expect(result.id).toBe("existing");
    expect(db.entries).toHaveLength(1);
    expect(db.entries[0].content).toBe("I prefer dark mode in all apps, especially at night");
  });

  it("merge: uses merged_content (not new content) for re-embedding", async () => {
    db.entries.push({
      id: "existing", content: "I prefer dark mode", tags: "[]", source: "api",
      created_at: Date.now(), vector_ids: '["existing"]', recall_count: 0, importance_score: 0,
    });
    const upsertMock = vi.fn().mockResolvedValue({ mutationId: "m" });
    env = makeTestEnv(db, {
      VECTORIZE: makeVectorizeMock({
        query: vi.fn().mockResolvedValue({
          matches: [{ id: "existing", score: 0.88, metadata: { parentId: "existing" } }],
        }),
        upsert: upsertMock,
      }),
      AI: makeContradictionAI('{"action":"merge","target_id":"existing","merged_content":"Combined merged memory"}'),
    });
    const { ctx } = makeCtx();
    await captureEntry("I like dark mode at night", [], "api", env, ctx);
    // The re-embedded vector metadata should contain the merged content
    const upsertedVectors = upsertMock.mock.calls[0][0] as any[];
    expect(upsertedVectors[0].metadata.content).toBe("Combined merged memory");
  });

  it("merge: deletes old vectors after re-embedding", async () => {
    db.entries.push({
      id: "existing", content: "I prefer dark mode", tags: "[]", source: "api",
      created_at: Date.now(), vector_ids: '["existing","existing-chunk-1"]', recall_count: 0, importance_score: 0,
    });
    const deleteByIdsMock = vi.fn().mockResolvedValue({ mutationId: "m" });
    env = makeTestEnv(db, {
      VECTORIZE: makeVectorizeMock({
        query: vi.fn().mockResolvedValue({
          matches: [{ id: "existing", score: 0.88, metadata: { parentId: "existing" } }],
        }),
        deleteByIds: deleteByIdsMock,
      }),
      AI: makeContradictionAI('{"action":"merge","target_id":"existing","merged_content":"Combined"}'),
    });
    const { ctx } = makeCtx();
    await captureEntry("I like dark mode at night", [], "api", env, ctx);
    // Only the stale chunk is deleted; the reused "existing" vector survives.
    // Per-upload vector ids (T-0089.1.1): the re-embed never reuses an old id, so every old one is retired.
    expect(deleteByIdsMock).toHaveBeenCalledWith(["existing", "existing-chunk-1"]);
  });

  // ── Smart merge: keep_both falls back to flagged (existing behaviour) ────────

  it("keep_both: stores new entry with duplicate-candidate tag (unchanged behaviour)", async () => {
    db.entries.push({
      id: "near", content: "I prefer dark mode", tags: "[]", source: "api",
      created_at: Date.now(), vector_ids: "[]", recall_count: 0, importance_score: 0,
    });
    env = makeTestEnv(db, {
      VECTORIZE: makeVectorizeMock({
        query: vi.fn().mockResolvedValue({
          matches: [{ id: "near", score: 0.88, metadata: { parentId: "near" } }],
        }),
      }),
      AI: makeContradictionAI('{"action":"keep_both"}'),
    });
    const { ctx } = makeCtx();
    const result = await captureEntry("I like dark themes", [], "api", env, ctx);
    expect(result.status).toBe("flagged");
    expect(db.entries).toHaveLength(2);
    const tags: string[] = JSON.parse(db.entries[1].tags);
    expect(tags).toContain("duplicate-candidate");
  });

  // ── Importance scoring ──────────────────────────────────────────────────────

  it("schedules importance scoring via ctx.waitUntil for stored entries", async () => {
    const { ctx, drain } = makeCtx();
    await captureEntry("Important decision", [], "api", env, ctx);
    await drain();
    expect(db.entries[0].importance_score).toBeGreaterThanOrEqual(1);
  });

  // ── Canonical auto-tagging ──────────────────────────────────────────────────

  it("promotes entry to status:canonical when classifyEntry returns canonical:true", async () => {
    function makeSseStream(response: string) {
      return new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(`data: {"response":${JSON.stringify(response)}}\n\n`));
          c.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
          c.close();
        },
      });
    }
    env = makeTestEnv(db, {
      AI: {
        run: vi.fn().mockImplementation(async (model: string) => {
          if (model === "@cf/baai/bge-small-en-v1.5")
            return { data: [new Array(384).fill(0.1)] };
          return makeSseStream('{"importance":5,"canonical":true}');
        }),
      } as unknown as Ai,
    });
    const { ctx, drain } = makeCtx();
    const result = await captureEntry("I will always prefer TypeScript over JavaScript", [], "api", env, ctx);
    expect(result.status).toBe("stored");
    await drain();
    const tags: string[] = JSON.parse(db.entries[0].tags);
    expect(tags).toContain("status:canonical");
  });

  it("does NOT add status: tag when classifyEntry returns canonical:false", async () => {
    function makeSseStream(response: string) {
      return new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(`data: {"response":${JSON.stringify(response)}}\n\n`));
          c.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
          c.close();
        },
      });
    }
    env = makeTestEnv(db, {
      AI: {
        run: vi.fn().mockImplementation(async (model: string) => {
          if (model === "@cf/baai/bge-small-en-v1.5")
            return { data: [new Array(384).fill(0.1)] };
          return makeSseStream('{"importance":2,"canonical":false}');
        }),
      } as unknown as Ai,
    });
    const { ctx, drain } = makeCtx();
    const result = await captureEntry("Had a nice lunch today", [], "api", env, ctx);
    expect(result.status).toBe("stored");
    await drain();
    const tags: string[] = JSON.parse(db.entries[0].tags);
    const hasStatusTag = tags.some(t => t.startsWith("status:"));
    expect(hasStatusTag).toBe(false);
  });

  // ── Re-read guard: status:draft blocks canonical auto-promotion ─────────────

  it("does NOT overwrite status:draft with status:canonical when classifier returns canonical:true", async () => {
    // Arrange: a canonical conflicting entry so the new entry is demoted to draft
    // before the async classify promise drains.
    db.entries.push({
      id: "canonical-conflict",
      content: "I live in NYC",
      tags: '["status:canonical"]',
      source: "api",
      created_at: Date.now(),
      vector_ids: '["canonical-vec"]',
      recall_count: 0,
      importance_score: 5,
    });

    // AI always returns canonical:true for the classification call, and the
    // contradiction-check JSON for the smart-merge call.
    env = makeTestEnv(db, {
      VECTORIZE: makeVectorizeMock({
        query: vi.fn().mockResolvedValue({
          matches: [{ id: "canonical-conflict", score: 0.72, metadata: { parentId: "canonical-conflict" } }],
        }),
      }),
      AI: {
        run: vi.fn().mockImplementation(async (model: string) => {
          if (model === "@cf/baai/bge-small-en-v1.5")
            return { data: [new Array(384).fill(0.1)] };
          // Both the smart-merge/contradiction call and the classify call get this
          // stream. The contradiction handler parses "contradicts/conflicting_id";
          // the classify handler parses "importance/canonical". Returning a JSON
          // object that satisfies both decoders lets a single mock serve both calls.
          return new ReadableStream({
            start(c) {
              const payload = '{"contradicts":true,"conflicting_id":"canonical-conflict","reason":"different city","importance":5,"canonical":true}';
              c.enqueue(new TextEncoder().encode(`data: {"response":${JSON.stringify(payload)}}\n\n`));
              c.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
              c.close();
            },
          });
        }),
      } as unknown as Ai,
    });

    const { ctx, drain } = makeCtx();
    const result = await captureEntry("I moved to LA", [], "api", env, ctx);

    // The capture itself must be contradiction_protected — new entry is stored as draft
    expect(result.status).toBe("contradiction_protected");
    if (result.status !== "contradiction_protected") return;

    // Drain all async work including the classify waitUntil
    await drain();

    // Re-read guard: status:draft must be preserved — NOT overwritten to canonical
    const newRow = db.entries.find(e => e.id === result.id);
    expect(newRow).toBeDefined();
    const tags: string[] = JSON.parse(newRow!.tags);
    expect(tags).toContain("status:draft");
    expect(tags).not.toContain("status:canonical");
  });

  // ── Kind auto-tagging ───────────────────────────────────────────────────────

  it("adds kind:episodic tag when classifyEntry returns kind:'episodic'", async () => {
    function makeSseStream(response: string) {
      return new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(`data: {"response":${JSON.stringify(response)}}\n\n`));
          c.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
          c.close();
        },
      });
    }
    env = makeTestEnv(db, {
      AI: {
        run: vi.fn().mockImplementation(async (model: string) => {
          if (model === "@cf/baai/bge-small-en-v1.5")
            return { data: [new Array(384).fill(0.1)] };
          return makeSseStream('{"importance":2,"canonical":false,"kind":"episodic"}');
        }),
      } as unknown as Ai,
    });
    const { ctx, drain } = makeCtx();
    const result = await captureEntry("Went for a run this morning", [], "api", env, ctx);
    expect(result.status).toBe("stored");
    await drain();
    const tags: string[] = JSON.parse(db.entries[0].tags);
    expect(tags).toContain("kind:episodic");
  });

  it("does NOT add any kind: tag when classifyEntry returns kind:null", async () => {
    function makeSseStream(response: string) {
      return new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(`data: {"response":${JSON.stringify(response)}}\n\n`));
          c.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
          c.close();
        },
      });
    }
    env = makeTestEnv(db, {
      AI: {
        run: vi.fn().mockImplementation(async (model: string) => {
          if (model === "@cf/baai/bge-small-en-v1.5")
            return { data: [new Array(384).fill(0.1)] };
          return makeSseStream('{"importance":3,"canonical":false}');
        }),
      } as unknown as Ai,
    });
    const { ctx, drain } = makeCtx();
    const result = await captureEntry("Some generic note", [], "api", env, ctx);
    expect(result.status).toBe("stored");
    await drain();
    const tags: string[] = JSON.parse(db.entries[0].tags);
    const hasKindTag = tags.some(t => t.startsWith("kind:"));
    expect(hasKindTag).toBe(false);
  });

  // ── Non-fatal error handling ────────────────────────────────────────────────

  it("stores to D1 and returns stored even when the Vectorize re-embed throws", async () => {
    env = makeTestEnv(db, {
      VECTORIZE: makeVectorizeMock({
        upsert: vi.fn().mockRejectedValue(new Error("Vectorize unavailable")),
      }),
    });
    const { ctx } = makeCtx();
    const result = await captureEntry("Note with broken vectorize", [], "api", env, ctx);
    expect(result.status).toBe("stored");
    expect(db.entries).toHaveLength(1);
  });

  // ── Transcript sources (PR B, #327) ─────────────────────────────────────────

  const existingNote = (source: string, importance = 3) => ({
    id: "existing", content: "We decided to use Vectorize for semantic search.", tags: '["work"]', source,
    created_at: Date.now(), vector_ids: '["existing-vec"]', recall_count: 0, importance_score: importance,
  });
  const nearMatch = () => makeVectorizeMock({
    query: vi.fn().mockResolvedValue({ matches: [{ id: "existing", score: 0.9, metadata: { parentId: "existing" } }] }),
  });

  it("a transcript never replaces a memory of another source — both rows survive, newcomer is a duplicate-candidate with a real id", async () => {
    db.entries = [existingNote("claude")];
    env = makeTestEnv(db, { VECTORIZE: nearMatch(), AI: makeContradictionAI('{"action":"replace","target_id":"existing"}') });
    const { ctx } = makeCtx();
    const result = await captureEntry("User: we decided on Vectorize.\n\nAssistant: noted.", ["proj"], "claude-code", env, ctx);
    expect(result.status).toBe("flagged");
    if (result.status !== "flagged") return;
    expect(db.entries).toHaveLength(2);
    expect(db.entries.find(e => e.id === "existing")!.content).toBe("We decided to use Vectorize for semantic search.");
    const added = db.entries.find(e => e.id === result.id);
    expect(added, "returned id must be a stored row").toBeDefined();
    expect(JSON.parse(added!.tags)).toContain("duplicate-candidate");
  });

  it("a codex-session transcript never replaces a memory of another source (same rule as claude-code)", async () => {
    db.entries = [existingNote("claude")];
    env = makeTestEnv(db, { VECTORIZE: nearMatch(), AI: makeContradictionAI('{"action":"replace","target_id":"existing"}') });
    const { ctx } = makeCtx();
    const result = await captureEntry("User: we decided on Vectorize.\n\nAssistant: noted.", ["proj"], "codex-session", env, ctx);
    expect(result.status).toBe("flagged");
    if (result.status !== "flagged") return;
    expect(db.entries).toHaveLength(2);
    expect(db.entries.find(e => e.id === "existing")!.content).toBe("We decided to use Vectorize for semantic search.");
  });

  it("an opencode-session transcript never replaces a memory of another source (same rule as claude-code)", async () => {
    db.entries = [existingNote("claude")];
    env = makeTestEnv(db, { VECTORIZE: nearMatch(), AI: makeContradictionAI('{"action":"replace","target_id":"existing"}') });
    const { ctx } = makeCtx();
    const result = await captureEntry("User: we decided on Vectorize.\n\nAssistant: noted.", ["proj"], "opencode-session", env, ctx);
    expect(result.status).toBe("flagged");
    if (result.status !== "flagged") return;
    expect(db.entries).toHaveLength(2);
    expect(db.entries.find(e => e.id === "existing")!.content).toBe("We decided to use Vectorize for semantic search.");
  });

  it("a devin-session transcript never replaces a memory of another source (same rule as claude-code)", async () => {
    db.entries = [existingNote("claude")];
    env = makeTestEnv(db, { VECTORIZE: nearMatch(), AI: makeContradictionAI('{"action":"replace","target_id":"existing"}') });
    const { ctx } = makeCtx();
    const result = await captureEntry("User: we decided on Vectorize.\n\nAssistant: noted.", ["proj"], "devin-session", env, ctx);
    expect(result.status).toBe("flagged");
    if (result.status !== "flagged") return;
    expect(db.entries).toHaveLength(2);
    expect(db.entries.find(e => e.id === "existing")!.content).toBe("We decided to use Vectorize for semantic search.");
  });

  it("a transcript may replace its own earlier capture (same source)", async () => {
    db.entries = [existingNote("claude-code")];
    env = makeTestEnv(db, { VECTORIZE: nearMatch(), AI: makeContradictionAI('{"action":"replace","target_id":"existing"}') });
    const { ctx } = makeCtx();
    const result = await captureEntry("User: longer tail of the same session.", [], "claude-code", env, ctx);
    expect(result.status).toBe("replaced");
    expect(db.entries).toHaveLength(1);
  });

  // The block threshold sits above the merge branch and must stay there: a
  // transcript that is byte-for-byte what is already stored is still dropped,
  // not stored a second time because of the guard below it.
  it("a transcript identical to an existing memory is still blocked", async () => {
    db.entries = [existingNote("claude")];
    env = makeTestEnv(db, {
      VECTORIZE: makeVectorizeMock({
        query: vi.fn().mockResolvedValue({ matches: [{ id: "existing", score: 0.97, metadata: { parentId: "existing" } }] }),
      }),
      AI: makeContradictionAI('{"action":"replace","target_id":"existing"}'),
    });
    const { ctx } = makeCtx();
    const result = await captureEntry("We decided to use Vectorize for semantic search.", [], "claude-code", env, ctx);
    expect(result.status).toBe("blocked");
    expect(db.entries).toHaveLength(1);
  });

  it("a protected target (importance >= 4) no longer produces a phantom id: the newcomer is stored", async () => {
    db.entries = [existingNote("api", 4)];
    env = makeTestEnv(db, { VECTORIZE: nearMatch(), AI: makeContradictionAI('{"action":"merge","target_id":"existing","merged_content":"merged"}') });
    const { ctx } = makeCtx();
    const result = await captureEntry("A near duplicate written by hand.", [], "api", env, ctx);
    expect(result.status).toBe("flagged");
    if (result.status !== "flagged") return;
    expect(db.entries.map(e => e.id)).toContain(result.id);
    expect(db.entries.find(e => e.id === "existing")!.content).toBe("We decided to use Vectorize for semantic search.");
  });

  it("a transcript that contradicts another source's memory becomes a draft and deprecates nothing", async () => {
    db.entries = [existingNote("claude")];
    env = makeTestEnv(db, {
      VECTORIZE: makeVectorizeMock({ query: vi.fn().mockResolvedValue({ matches: [{ id: "existing", score: 0.7, metadata: { parentId: "existing" } }] }) }),
      AI: makeContradictionAI('{"contradicts": true, "conflicting_id": "existing", "reason": "reversed decision"}'),
    });
    const { ctx } = makeCtx();
    const result = await captureEntry("User: actually let's not use Vectorize.\n\nAssistant: understood.", [], "claude-code", env, ctx);
    expect(result.status).toBe("contradiction_protected");
    const existing = db.entries.find(e => e.id === "existing")!;
    expect(JSON.parse(existing.tags)).not.toContain("status:deprecated");
    expect(existing.vector_ids).toBe('["existing-vec"]');
    expect((env.VECTORIZE.deleteByIds as any)).not.toHaveBeenCalled();
    const added = db.entries.find(e => e.id !== "existing")!;
    expect(JSON.parse(added.tags)).toContain("status:draft");
  });

  // T-0089.2.1: "a hand-written contradiction still supersedes" moved to test/integration/supersede.test.ts, on real SQLite: a contradiction
  // now supersedes (one batch the hand-written D1 mock cannot run) instead of deprecating.

  // ── Prompt Capsule definitions (#329) ───────────────────────────────────────

  const capsuleTags = ["capsule:core", "capsule-slot:identity", "status:canonical"];

  it("a capsule-tagged capture judged a mergeable duplicate is stored as its own row with its tags intact", async () => {
    db.entries = [existingNote("api", 2)];
    env = makeTestEnv(db, {
      VECTORIZE: nearMatch(),
      AI: makeContradictionAI('{"action":"merge","target_id":"existing","merged_content":"merged"}'),
    });
    const { ctx } = makeCtx();
    const result = await captureEntry("The user prefers concise answers.", capsuleTags, "api", env, ctx);
    expect(result.status).toBe("flagged");
    if (result.status !== "flagged") return;
    expect(db.entries).toHaveLength(2);
    expect(db.entries.find(e => e.id === "existing")!.content).toBe("We decided to use Vectorize for semantic search.");
    const tags: string[] = JSON.parse(db.entries.find(e => e.id === result.id)!.tags);
    expect(tags).toEqual(expect.arrayContaining(capsuleTags));
  });

  it("a capsule-tagged capture judged a contradiction is demoted to draft", async () => {
    db.entries = [{ ...existingNote("api"), tags: '["status:canonical"]' }];
    env = makeTestEnv(db, {
      VECTORIZE: makeVectorizeMock({
        query: vi.fn().mockResolvedValue({ matches: [{ id: "existing", score: 0.7, metadata: { parentId: "existing" } }] }),
      }),
      AI: makeContradictionAI('{"contradicts": true, "conflicting_id": "existing", "reason": "reversed decision"}'),
    });
    let insertedTags = "";
    const originalPush = db.entries.push.bind(db.entries);
    vi.spyOn(db.entries, "push").mockImplementation((...rows) => {
      insertedTags = rows[0].tags;
      return originalPush(...rows);
    });
    const { ctx } = makeCtx();
    const result = await captureEntry("We use keyword search only.", capsuleTags, "api", env, ctx);
    expect(JSON.parse(insertedTags)).toContain("status:draft");
    expect(result.status).toBe("contradiction_protected");
    if (result.status !== "contradiction_protected") return;
    expect(result.entryStatus).toBe("draft");
    const tags: string[] = JSON.parse(db.entries.find(e => e.id === result.id)!.tags);
    expect(tags).not.toContain("status:canonical");
    expect(tags).toContain("status:draft");
    expect(tags).not.toContain("contradiction-resolved");
    expect(JSON.parse(db.entries.find(e => e.id === "existing")!.tags)).toContain("status:canonical");
  });

  it("an exact duplicate capsule definition is stored with its own tags", async () => {
    db.entries = [existingNote("api")];
    env = makeTestEnv(db, {
      VECTORIZE: makeVectorizeMock({
        query: vi.fn().mockResolvedValue({ matches: [{ id: "existing", score: 0.97, metadata: { parentId: "existing" } }] }),
      }),
    });
    const { ctx } = makeCtx();
    const result = await captureEntry("We decided to use Vectorize for semantic search.", capsuleTags, "api", env, ctx);
    expect(result.status).toBe("stored");
    expect(db.entries).toHaveLength(2)
    expect(JSON.parse(db.entries[1].tags)).toEqual(expect.arrayContaining(capsuleTags));
  });
});
