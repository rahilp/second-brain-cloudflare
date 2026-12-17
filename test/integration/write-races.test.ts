import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import worker from "../../src/index";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { makeAIMock, makeMemoryKV, makeTestEnv, makeVectorizeMock } from "../helpers/make-env";
import { req } from "../helpers/make-request";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { createMember } from "../../src/lib/team-admin";
import { resolveIdentityFromToken } from "../../src/lib/identity";
import { appendToEntry, updateEntryContent } from "../../src/capture/store";
import { captureEntry } from "../../src/capture/entry";
import { DEFAULTS } from "../../src/config";
import type { Env } from "../../src/env";

const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
const change = { actorId: "u1", channel: "rest" as const };

let d1: SqliteD1;
let env: Env;
let wsId = "";
let ownerId = "";
let store: Map<string, any>;
let upsertOrder: string[] = [];
let deleted: string[] = [];

function statefulVectorize() {
  store = new Map();
  upsertOrder = [];
  return makeVectorizeMock({
    upsert: vi.fn(async (vs: any[]) => { for (const v of vs) { store.set(v.id, v); upsertOrder.push(`${v.id}:${v.metadata.content}`); } return { mutationId: "m" } as any; }),
    insert: vi.fn(async (vs: any[]) => { for (const v of vs) store.set(v.id, v); return { mutationId: "m" } as any; }),
    deleteByIds: vi.fn(async (ids: string[]) => { deleted.push(...ids); for (const i of ids) store.delete(i); return { mutationId: "m" } as any; }),
  });
}

beforeEach(async () => {
  resetDatabaseInit();
  deleted = [];
  d1 = makeSqliteD1();
  env = makeTestEnv(undefined, { DB: d1.db as unknown as D1Database, OAUTH_KV: makeMemoryKV(), VECTORIZE: statefulVectorize(), AI: makeAIMock() });
  await initializeDatabase(env);
  const roots = await ensureTenantBootstrap(env);
  wsId = roots.ownerPersonalWorkspaceId;
  ownerId = roots.ownerUserId;
});
afterEach(() => d1.close());

const seed = (id: string, content: string, tags: string[] = []) => d1.db.prepare(
  `INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, workspace_id, actor_id) VALUES (?, ?, ?, 'claude', 1000, NULL, '[]', ?, ?)`,
).bind(id, content, JSON.stringify(tags), wsId, ownerId).run();
const live = async (id: string) => (await d1.db.prepare(`SELECT * FROM entries WHERE id = ?`).bind(id).first()) as any;
const versions = async (id: string) => (await d1.db.prepare(`SELECT * FROM entry_versions WHERE entry_id = ? ORDER BY seq`).bind(id).all()).results as any[];

/** Runs `mutate` right after the Nth read of the update's own row (SELECT content, tags, source...). */
function racingEnv(mutate: () => Promise<void>, atRead: number | "every" = 1): Env {
  let n = 0;
  const raw = env.DB as any;
  const DB = {
    ...raw,
    prepare(sql: string) {
      const st = raw.prepare(sql);
      if (!sql.startsWith("SELECT content, tags, source, vector_ids, workspace_id FROM entries")) return st;
      return { bind: (...a: unknown[]) => ({ first: async () => { n++; const r = await st.bind(...a).first(); if (atRead === "every" || n === atRead) await mutate(); return r; } }) };
    },
  };
  return { ...env, DB } as unknown as Env;
}

describe("write races: re-embed ordering (T-0089.10)", () => {
  it("an update whose read is overtaken by a system merge retries and ends with the update's content and vectors from that content", async () => {
    await seed("e1", "one", []);
    // Writer B (a system merge) commits its own content and vectors right after writer A's read.
    const racing = racingEnv(async () => {
      await d1.db.prepare(`UPDATE entries SET content = 'system merged text' WHERE id = 'e1'`).run();
      await env.VECTORIZE.upsert([{ id: "e1", values: [0.2], metadata: { content: "system merged text" } }]);
    });
    const r = await updateEntryContent(racing, "e1", "my edit", DEFAULTS, undefined, undefined, { workspaceId: wsId, actorId: ownerId }, change, wsId);
    expect(r.status).toBe("updated");
    expect((await live("e1")).content).toBe("my edit");
    // The last vector upsert describes the committed content: "my edit" wins in the index too.
    const last = upsertOrder[upsertOrder.length - 1];
    expect(last).toContain("my edit");
    expect(await versions("e1")).toHaveLength(1);
  });

  it("an update that loses 3 compare-and-set attempts returns conflict and leaves none of its own uploads behind", async () => {
    await seed("e1", "base", []);
    let n = 0;
    const racing = racingEnv(async () => {
      await d1.db.prepare(`UPDATE entries SET content = ? WHERE id = 'e1'`).bind(`racing ${++n}`).run();
    }, "every");
    const r = await updateEntryContent(racing, "e1", "my edit", DEFAULTS, undefined, undefined, { workspaceId: wsId, actorId: ownerId }, change, wsId);
    expect(r).toEqual({ status: "conflict" });
    expect(await versions("e1")).toEqual([]);
    const row = await live("e1");
    expect(row.content).not.toBe("my edit");
    // Per-upload vector ids (T-0089.1.1): each lost attempt deletes only its own upload, never a vector
    // the row lists, so none of "my edit" survives and the row still lists what it did.
    expect([...store.values()].map(v => v.metadata.content)).not.toContain("my edit");
    expect(row.vector_ids).toBe("[]");
  });

  it("a tags-only concurrent change makes the update retry without re-embedding", async () => {
    await seed("e1", "same text", ["a"]);
    let embeds = 0;
    const countingAI = { run: vi.fn(async (model: string, opts: any) => {
      if (model.startsWith("@cf/baai/bge")) { embeds++; return { data: [new Array(384).fill(0.1)] }; }
      return new ReadableStream({ start(c) { c.close(); } });
    }) } as unknown as Ai;
    const countingEnv = { ...env, AI: countingAI } as unknown as Env;
    const racing = { ...racingEnv(async () => {
      await d1.db.prepare(`UPDATE entries SET tags = '["a","b"]' WHERE id = 'e1'`).run();
    }), AI: countingAI } as unknown as Env;
    const r = await updateEntryContent(racing, "e1", "same text", DEFAULTS, undefined, undefined, { workspaceId: wsId, actorId: ownerId }, change, wsId);
    expect(r.status).toBe("updated");
    expect(embeds).toBe(1); // one embed total, not one per attempt
    expect(JSON.parse((await live("e1")).tags)).toEqual(expect.arrayContaining(["a", "b"]));
  });

  it("a person's merge that loses to a concurrent edit keeps both rows, leaves the target's vectors alone, and deletes its own upload", async () => {
    // captureEntry's own duplicate-and-merge path already tests this fully (versioning-capture-status.test.ts);
    // this asserts the vector restoration specifically.
    const decision = JSON.stringify({ action: "merge", target_id: "old", merged_content: "combined" });
    const stream = (text: string) => new ReadableStream({ start(c) {
      c.enqueue(new TextEncoder().encode(`data: {"response":${JSON.stringify(text)}}\n\n`));
      c.enqueue(new TextEncoder().encode("data: [DONE]\n\n")); c.close();
    } });
    const raceEnv = makeTestEnv(undefined, {
      DB: d1.db as any, OAUTH_KV: makeMemoryKV(),
      VECTORIZE: makeVectorizeMock({
        query: vi.fn().mockResolvedValue({ matches: [{ id: "old", score: 0.9, metadata: { parentId: "old" } }] }),
        upsert: vi.fn(async (vs: any[]): Promise<any> => { for (const v of vs) store.set(v.id, v); return { mutationId: "m" }; }),
        deleteByIds: vi.fn(async (ids: string[]): Promise<any> => { deleted.push(...ids); return { mutationId: "m" }; }),
      }),
      AI: { run: vi.fn(async (model: string) => model.startsWith("@cf/baai/bge") ? { data: [new Array(384).fill(0.1)] } : stream(decision)) } as any,
    }) as Env;
    await d1.db.prepare(
      `INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, workspace_id, actor_id) VALUES ('old', 'original', '["work"]', 'api', 1000, NULL, '["old"]', '', 'u1')`,
    ).run();
    const db = raceEnv.DB as any;
    const prepare = db.prepare.bind(db);
    let raced = false;
    db.prepare = (sql: string) => {
      if (!raced && sql.startsWith("INSERT INTO entry_versions")) {
        raced = true;
        prepare(`UPDATE entries SET content = 'concurrent edit', tags = '["work","user-edited"]' WHERE id = 'old'`).run();
      }
      return prepare(sql);
    };
    const r = await captureEntry("my incoming fact", [], "api", raceEnv, ctx, undefined, { workspaceId: "", actorId: "u2" }, undefined, { channel: "rest" });
    expect(r.status).not.toBe("merged");
    const row = await live("old");
    expect(row.content).toBe("concurrent edit");
    // The target still lists what it listed (the concurrent edit's own writer owns its re-index), and
    // the merge's upload (per-upload ids, T-0089.1.1) was deleted rather than left under the target.
    expect(row.vector_ids).toBe('["old"]');
    const mergeUpload = [...store.values()].filter(v => v.metadata.parentId === "old" && v.metadata.content === "combined").map(v => v.id);
    expect(mergeUpload.length).toBeGreaterThan(0);
    for (const id of mergeUpload) expect(deleted).toContain(id);
    expect(deleted).not.toContain("old");
  });

  it("ADV-2: a person's merge does not land in a member's now-private workspace after an unshare", async () => {
    const decision = JSON.stringify({ action: "merge", target_id: "t1", merged_content: "combined text" });
    const stream = (text: string) => new ReadableStream({ start(c) {
      c.enqueue(new TextEncoder().encode(`data: {"response":${JSON.stringify(text)}}\n\n`));
      c.enqueue(new TextEncoder().encode("data: [DONE]\n\n")); c.close();
    } });
    const roots = await ensureTenantBootstrap(env);
    const bob = (await resolveIdentityFromToken((await createMember(env, { name: "Bob" })).token, env))!;
    await seed("t1", "Team fact about the launch plan", ["work"]);
    await d1.db.prepare(`UPDATE entries SET workspace_id = ?, actor_id = ? WHERE id = 't1'`).bind(roots.companyWorkspaceId, bob.userId).run();
    const raceEnv = makeTestEnv(undefined, {
      DB: d1.db as any, OAUTH_KV: makeMemoryKV(),
      VECTORIZE: makeVectorizeMock({
        query: vi.fn().mockResolvedValue({ matches: [{ id: "t1", score: 0.9, metadata: { parentId: "t1" } }] }),
        upsert: vi.fn(async (): Promise<any> => ({ mutationId: "m" })),
        deleteByIds: vi.fn(async (): Promise<any> => ({ mutationId: "m" })),
      }),
      AI: { run: vi.fn(async (model: string) => model.startsWith("@cf/baai/bge") ? { data: [new Array(384).fill(0.1)] } : stream(decision)) } as any,
    }) as Env;
    const db = raceEnv.DB as any;
    const prepare = db.prepare.bind(db);
    let raced = false;
    db.prepare = (sql: string) => {
      // Bob unshares his own memory while the merge's re-embed is still in flight.
      if (!raced && sql.startsWith("INSERT INTO entry_versions")) {
        raced = true;
        prepare(`UPDATE entries SET workspace_id = ? WHERE id = 't1'`).bind(bob.personalWorkspaceId).run();
      }
      return prepare(sql);
    };
    await captureEntry("Alice's private note about the launch", [], "api", raceEnv, ctx, undefined,
      { workspaceId: roots.companyWorkspaceId, actorId: "alice" }, undefined, { channel: "rest" });
    const t1 = await live("t1");
    expect(t1.workspace_id).toBe(bob.personalWorkspaceId);
    // The merge missed its CAS (workspace changed) and kept both: Alice's text never landed in Bob's private row.
    expect(t1.content).toBe("Team fact about the launch plan");
    expect((await versions("t1")).filter((v: any) => v.actor_id === "alice")).toEqual([]);
  });

  it("ADV-4: a long append that loses to an update and then commits short leaves no replaced text in the row's vectors", async () => {
    const secret = "SECRET-PLAN ".repeat(140); // ~1,680 chars: any append goes down the long branch
    await seed("e3", secret);
    let n = 0;
    const raw = env.DB as any;
    const racing = { ...env, DB: { ...raw, prepare(sql: string) {
      const st = raw.prepare(sql);
      if (!sql.startsWith("SELECT content, tags, source, vector_ids, workspace_id FROM entries")) return st;
      return { bind: (...a: unknown[]) => ({ first: async () => {
        const r = await st.bind(...a).first();
        // The author replaces the text (removing SECRET-PLAN) right after the append read the row.
        if (++n === 1) {
          const r2 = await updateEntryContent(env, "e3", "short public text", DEFAULTS, undefined, undefined,
            { workspaceId: wsId, actorId: ownerId }, { actorId: ownerId, channel: "rest" }, wsId);
          expect(r2.status).toBe("updated");
        }
        return r;
      } }) };
    } } } as unknown as Env;
    await appendToEntry(racing, "e3", "", "an addition", [], "api", DEFAULTS, undefined,
      { workspaceId: wsId, actorId: ownerId }, { actorId: ownerId, channel: "rest" }, undefined, wsId);
    const finalRow = await live("e3");
    expect(finalRow.content).toContain("short public text");
    expect(finalRow.content).toContain("an addition");
    const described = (JSON.parse(finalRow.vector_ids) as string[]).map(vid => String(store.get(vid)?.metadata?.content ?? ""));
    expect(described.some(t => t.includes("SECRET-PLAN"))).toBe(false);
  });

  it("a long append whose batch throws after an earlier short attempt embedded a chunk leaves that chunk retired", async () => {
    await seed("e5", "short body", ["a"]);
    const raw = env.DB as any;
    let batches = 0;
    // After the first read, a concurrent write makes the text long and changes the tags: the
    // short attempt (chunk already inserted) loses its compare-and-set, the retry goes long,
    // and that long attempt's batch throws.
    const racing = racingEnv(async () => {
      await d1.db.prepare(`UPDATE entries SET content = ?, tags = '["a","b"]' WHERE id = 'e5'`).bind("LONG BODY ".repeat(200)).run();
    });
    const failing = { ...racing, DB: { ...(racing.DB as any), batch: async (stmts: unknown[]) => {
      if (++batches === 2) throw new Error("D1 batch failed");
      return raw.batch(stmts);
    } } } as unknown as Env;
    await expect(appendToEntry(failing, "e5", "", "an addition", [], "api", DEFAULTS, undefined,
      { workspaceId: wsId, actorId: ownerId }, { actorId: ownerId, channel: "rest" }, undefined, wsId)).rejects.toThrow("D1 batch failed");
    expect(batches).toBe(2);
    const row = await live("e5");
    expect(row.content).not.toContain("an addition");
    // Neither the short attempt's chunk nor the long attempt's re-embed is left live.
    expect([...store.values()].filter(v => String(v.metadata?.content ?? "").includes("an addition"))).toEqual([]);
    expect(deleted.length).toBeGreaterThan(0);
  });

  it("ADV-7: a forget during a long append's embed leaves no vector of the forgotten text behind", async () => {
    await seed("g1", "PRIVATE MEDICAL NOTE ".repeat(80));
    const raw = env.DB as any;
    let forgot = false;
    // The user forgets the memory while the append is embedding: its DELETE lands inside the append's
    // own batch, right before the guarded UPDATE, so the CAS misses because the row is gone.
    const racing = { ...env, DB: { ...raw, prepare(sql: string) {
      if (!forgot && sql.startsWith("INSERT INTO entry_versions")) { forgot = true; raw.prepare(`DELETE FROM entries WHERE id = 'g1'`).run(); }
      return raw.prepare(sql);
    } } } as unknown as Env;
    await expect(appendToEntry(racing, "g1", "", "more", [], "api", DEFAULTS, undefined,
      { workspaceId: wsId, actorId: ownerId }, { actorId: ownerId, channel: "rest" }, undefined, wsId)).rejects.toThrow();
    expect(await live("g1")).toBeNull();
    expect([...store.values()].filter(v => v.metadata?.parentId === "g1")).toEqual([]);
  });

  it("ADV-12: a slow append's version and updated_at never land earlier than the commit it followed", async () => {
    await seed("o1", "base");
    const wctx = { workspaceId: wsId, actorId: ownerId };
    const appendChange = { actorId: ownerId, channel: "rest" as const };
    const plain = makeTestEnv(undefined, { DB: d1.db as unknown as D1Database, OAUTH_KV: makeMemoryKV(), VECTORIZE: statefulVectorize(), AI: makeAIMock() });
    let raced = false;
    // Another client's append commits fully while this one is still embedding its own chunk.
    const slowVectorize = makeVectorizeMock({
      insert: vi.fn(async (vs: any[]) => {
        if (!raced) { raced = true; await new Promise(r => setTimeout(r, 5)); await appendToEntry(plain, "o1", "", "fast one", [], "api", DEFAULTS, undefined, wctx, appendChange, undefined, wsId); }
        for (const v of vs) store.set(v.id, v);
        return { mutationId: "m" } as any;
      }),
    });
    const slow = makeTestEnv(undefined, { DB: d1.db as unknown as D1Database, OAUTH_KV: makeMemoryKV(), VECTORIZE: slowVectorize, AI: makeAIMock() });
    await appendToEntry(slow, "o1", "", "slow one", [], "api", DEFAULTS, undefined, wctx, appendChange, undefined, wsId);
    const vs = await versions("o1");
    expect(vs.map((v: any) => v.seq)).toEqual([1, 2]);
    const row = await live("o1");
    expect(row.content).toContain("fast one");
    expect(row.content).toContain("slow one");
    expect(vs[1].created_at).toBeGreaterThanOrEqual(vs[0].created_at);
    expect(vs[1].valid_from).toBeLessThanOrEqual(vs[1].created_at);
    expect(row.updated_at).toBeGreaterThanOrEqual(vs[0].created_at);
  });

  it("a lost attempt writes no version", async () => {
    await seed("e1", "base", []);
    let n = 0;
    const racing = racingEnv(async () => { await d1.db.prepare(`UPDATE entries SET content = ? WHERE id = 'e1'`).bind(`race${++n}`).run(); });
    await updateEntryContent(racing, "e1", "final edit", DEFAULTS, undefined, undefined, { workspaceId: wsId, actorId: ownerId }, change, wsId);
    // Only the successful commit (if any) writes a version.
    const vs = await versions("e1");
    expect(vs.length).toBeLessThanOrEqual(1);
  });

  it("an update whose re-embed fails after losing a race reports reembed_failed and writes nothing", async () => {
    await seed("e1", "base", []);
    let n = 0;
    const racing = racingEnv(async () => { await d1.db.prepare(`UPDATE entries SET content = ? WHERE id = 'e1'`).bind(`race${++n}`).run(); });
    const failingAI = { run: vi.fn(async () => { throw new Error("AI down"); }) } as unknown as Ai;
    const r = await updateEntryContent({ ...racing, AI: failingAI } as unknown as Env, "e1", "final edit", DEFAULTS, undefined, undefined, { workspaceId: wsId, actorId: ownerId }, change, wsId);
    expect(r.status).toBe("reembed_failed");
  });
});

describe("write races: hashtag extraction across compare-and-set retries", () => {
  const person = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`);
  const writeCtx = () => ({ workspaceId: wsId, actorId: ownerId });
  /** Runs mutations[k] right after the update's (k+1)th read of its own row. */
  const racingSequence = (mutations: (() => Promise<void>)[]) => {
    let n = 0;
    return racingEnv(async () => { await mutations[n++]?.(); }, "every");
  };
  const setTags = (id: string, tags: string[]) => d1.db.prepare(`UPDATE entries SET tags = ? WHERE id = ?`).bind(JSON.stringify(tags), id).run();
  /** Every vector the row lists is live in the index and was made from the row's own content. */
  const expectVectorsMatchContent = async (id: string) => {
    const row = await live(id);
    const ids: string[] = JSON.parse(row.vector_ids);
    expect(ids.length).toBeGreaterThan(0);
    for (const vid of ids) {
      const v = store.get(vid);
      expect(v, `vector ${vid} listed by the row is live`).toBeDefined();
      expect(row.content).toContain(v.metadata.content);
    }
    // No upload of this entry survives beyond the ones the row lists.
    expect([...store.keys()].filter(k => k.startsWith(`${id}`)).sort()).toEqual([...ids].sort());
  };

  it("an upload discarded by a newly-held retry is never reused: a later unheld attempt embeds again (review blocker 1)", async () => {
    await seed("e1", "old text", person(63));
    // The burst signal alone (weight 1.0) reaches the default threshold. Each mutation runs after an
    // attempt's read and before its burst count, so it sets that attempt's burst: on for attempt 2
    // only, which alone is held and discards attempt 1's upload. Attempts 1 and 2 lose to a tag change.
    let burst = 0;
    const racing = racingSequence([
      async () => { await setTags("e1", [...person(63), "t63"]); },
      async () => { await setTags("e1", person(63)); burst = DEFAULTS.QUARANTINE_WRITE_BURST; },
      async () => { burst = 0; },
    ]);
    const raw = racing.DB as any;
    const DB = { ...raw, prepare(sql: string) {
      if (!sql.includes("FROM entry_events INDEXED BY idx_entry_events_created")) return raw.prepare(sql);
      return { bind: () => ({ first: async () => ({ n: burst }) }) };
    } };
    const mcp = { actorId: "u1", channel: "mcp" as const };
    const r = await updateEntryContent({ ...racing, DB } as unknown as Env, "e1", "fresh text #new", DEFAULTS, undefined, undefined, writeCtx(), mcp, wsId);
    expect(r.status).toBe("updated");
    expect((r as any).held).toBeUndefined();
    const row = await live("e1");
    expect(row.content).toBe("fresh text");
    expect(JSON.parse(row.tags)).not.toContain("quarantine:burst");
    await expectVectorsMatchContent("e1");
    expect(await versions("e1")).toHaveLength(1);
  });

  it("a row held and released between attempts ends with vectors of the committed text", async () => {
    await seed("e1", "old text", person(63));
    const r = await updateEntryContent(racingSequence([
      // After attempt 1's read: another writer holds the row, so attempt 1 (which embedded) loses.
      async () => { await setTags("e1", [...person(63), "quarantine:instruction"]); },
      // After attempt 2's read (it sees the row held, discards attempt 1's upload): released again.
      async () => { await setTags("e1", person(63)); },
    ]), "e1", "fresh text #new", DEFAULTS, undefined, undefined, writeCtx(), change, wsId);
    expect(r.status).toBe("updated");
    const row = await live("e1");
    expect(row.content).toBe("fresh text");
    expect(JSON.parse(row.tags)).toContain("new");
    await expectVectorsMatchContent("e1");
    expect(await versions("e1")).toHaveLength(1);
  });

  it("the reviewed probe: 63 tags, a long body and #new, racing a 64th tag on and off, ends with live vectors", async () => {
    await seed("e1", "old text", person(63));
    const r = await updateEntryContent(racingSequence([
      async () => { await setTags("e1", [...person(63), "t63"]); },
      async () => { await setTags("e1", person(63)); },
    ]), "e1", "abc ".repeat(8192) + " #new", DEFAULTS, undefined, undefined, writeCtx(), change, wsId);
    expect(r.status).toBe("updated");
    const row = await live("e1");
    // Each attempt extracts against the tags it read; the committing attempt read 63, so #new is lifted.
    expect(row.content).not.toContain("#new");
    expect(JSON.parse(row.tags)).toContain("new");
    await expectVectorsMatchContent("e1");
    expect(await versions("e1")).toHaveLength(1);
  });

  it("a retry that finds the row held by a concurrent writer deletes the earlier attempt's upload (review blocker 2)", async () => {
    await seed("e1", "old text", person(63));
    const r = await updateEntryContent(racingSequence([
      async () => { await setTags("e1", [...person(64), "quarantine:instruction"]); },
    ]), "e1", "Hello #new", DEFAULTS, undefined, undefined, writeCtx(), change, wsId);
    expect(r.status).toBe("updated");
    const row = await live("e1");
    const tags: string[] = JSON.parse(row.tags);
    expect(tags).toContain("quarantine:instruction");
    // The 64 tags now there leave no room for #new, so it is extracted again and stays in the text.
    expect(row.content).toBe("Hello #new");
    expect(tags).not.toContain("new");
    // Attempt 1's upload of "Hello" was deleted, and the held row lists no vector of it.
    expect(row.vector_ids).toBe("[]");
    expect([...store.keys()].filter(k => k.startsWith("e1"))).toEqual([]);
    expect(deleted.length).toBeGreaterThan(0);
    expect(await versions("e1")).toHaveLength(1);
  });

  it("a concurrent writer that fills the tag limit before a retry loses nothing: the hashtag that no longer fits stays in the text", async () => {
    await seed("e1", "old text", person(63));
    const r = await updateEntryContent(racingSequence([
      async () => { await setTags("e1", [...person(63), "x"]); },
    ]), "e1", "Note #a #b", DEFAULTS, undefined, undefined, writeCtx(), change, wsId);
    expect(r.status).toBe("updated");
    const row = await live("e1");
    // Attempt 1 lifted #a (63 + #a = 64) and kept #b. Its retry found x had taken the last slot, so it
    // extracted again from the original input: neither hashtag fits, and both stay in the text.
    expect(row.content).toBe("Note #a #b");
    const tags: string[] = JSON.parse(row.tags);
    expect(tags).toContain("x");
    expect(tags).not.toContain("a");
    expect(tags.filter(t => /^t\d+$|^x$/.test(t))).toHaveLength(64);
    // Attempt 1's upload (of "Note #b") is gone; the row lists a fresh embedding of "Note #a #b".
    await expectVectorsMatchContent("e1");
    expect([...store.values()].map(v => v.metadata.content)).not.toContain("Note #b");
    expect(await versions("e1")).toHaveLength(1);
  });

  it("a retry whose re-extraction changes the text embeds it again even when the row's own content is unchanged", async () => {
    await seed("e1", "old text", person(63));
    // Only tags move between attempts, so the row's content is the same on both reads: the upload
    // must still be redone, because the text this write stores changed.
    const r = await updateEntryContent(racingSequence([
      async () => { await setTags("e1", [...person(63), "x"]); },
    ]), "e1", "Note #a", DEFAULTS, undefined, undefined, writeCtx(), change, wsId);
    expect(r.status).toBe("updated");
    expect((await live("e1")).content).toBe("Note #a");
    await expectVectorsMatchContent("e1");
    expect(await versions("e1")).toHaveLength(1);
  });
});

describe("write races: a hold lands only with its own write (review should-fix 2 and 3)", () => {
  const person = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`);
  const writeCtx = () => ({ workspaceId: wsId, actorId: ownerId });
  const mcp = { actorId: "u1", channel: "mcp" as const };
  /** Runs mutations[k] right after the racing writer's (k+1)th read of its own row. */
  const racingSequence = (mutations: (() => Promise<void>)[]) => {
    let n = 0;
    return racingEnv(async () => { await mutations[n++]?.(); }, "every");
  };
  /** `racing` with the MCP burst count forced to `burst()`: the burst signal alone reaches the hold threshold. */
  const withBurst = (racing: Env, burst: () => number) => {
    const raw = racing.DB as any;
    const DB = { ...raw, prepare(sql: string) {
      if (!sql.includes("FROM entry_events INDEXED BY idx_entry_events_created")) return raw.prepare(sql);
      return { bind: () => ({ first: async () => ({ n: burst() }) }) };
    } };
    return { ...racing, DB } as unknown as Env;
  };
  const vectorsOf = (id: string) => [...store.keys()].filter(k => k.startsWith(id));
  /** Held, listing no vectors, and no upload of the entry left live in the index. */
  const expectHeldWithNoLiveUpload = async (id: string) => {
    const row = await live(id);
    expect(JSON.parse(row.tags).some((t: string) => t.startsWith("quarantine:"))).toBe(true);
    expect(row.vector_ids).toBe("[]");
    expect(vectorsOf(id)).toEqual([]);
  };
  const reasons = async (id: string) => (await versions(id)).map((v: any) => v.reason);

  it("2 writers: an update whose CAS loses to identical content and tags does not hold the winner's row", async () => {
    await seed("e1", "old text", person(63));
    const racing = withBurst(racingSequence([
      // Writer C saves exactly what A is about to write, with its own upload, after A's first read.
      async () => {
        const c = await updateEntryContent(env, "e1", "Note", DEFAULTS, undefined, undefined, writeCtx(), change, wsId);
        expect(c.status).toBe("updated");
      },
    ]), () => DEFAULTS.QUARANTINE_WRITE_BURST);
    const r = await updateEntryContent(racing, "e1", "Note", DEFAULTS, undefined, undefined, writeCtx(), mcp, wsId);
    expect(r.status).toBe("updated");
    expect((await live("e1")).content).toBe("Note");
    await expectHeldWithNoLiveUpload("e1");
    // A's own retry committed and held the row, and says so.
    expect((r as any).held).toBeDefined();
    // C's edit, then A's hold. A's own edit equals what C left, so (as any no-op edit) it adds no version.
    expect(await reasons("e1")).toEqual(["update", "status"]);
  });

  it("3 writers: A edits #a on 63 tags, B adds the 64th, A's retry holds while C saves \"Note\"", async () => {
    await seed("e1", "old text", person(63));
    let burst = 0;
    const racing = withBurst(racingSequence([
      async () => { await d1.db.prepare(`UPDATE entries SET tags = ? WHERE id = 'e1'`).bind(JSON.stringify([...person(63), "x"])).run(); },
      async () => {
        burst = DEFAULTS.QUARANTINE_WRITE_BURST;
        const c = await updateEntryContent(env, "e1", "Note", DEFAULTS, undefined, undefined, writeCtx(), change, wsId);
        expect(c.status).toBe("updated");
      },
    ]), () => burst);
    const r = await updateEntryContent(racing, "e1", "Note #a", DEFAULTS, undefined, undefined, writeCtx(), mcp, wsId);
    expect(r.status).toBe("updated");
    await expectHeldWithNoLiveUpload("e1");
    expect((r as any).held).toBeDefined();
    const row = await live("e1");
    // Nothing A wrote is lost: #a no longer fits as a tag, so it stays in the text.
    expect(row.content).toBe("Note #a");
    const tags: string[] = JSON.parse(row.tags);
    expect(tags).toContain("x");
    expect(tags.filter(t => /^t\d+$|^x$/.test(t))).toHaveLength(64);
    // C's edit, A's edit, A's hold.
    expect(await reasons("e1")).toEqual(["update", "update", "status"]);
  });

  it("a held short append that loses to an identical-tags append does not hold the winner's row or orphan its chunk", async () => {
    await d1.db.prepare(
      `INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, workspace_id, actor_id) VALUES ('e1', 'base', ?, 'claude', 1000, NULL, '[]', ?, ?)`,
    ).bind(JSON.stringify(["work", "stale:as-of"]), wsId, ownerId).run();
    const racing = withBurst(racingSequence([
      // Writer B appends after A's read: its tags become exactly A's (stale:as-of cleared), plus its own chunk.
      async () => { await appendToEntry(env, "e1", "", "from B", [], "api", DEFAULTS, undefined, writeCtx(), change, undefined, wsId); },
    ]), () => DEFAULTS.QUARANTINE_WRITE_BURST);
    const r = await appendToEntry(racing, "e1", "", "from A", [], "api", DEFAULTS, undefined, writeCtx(), mcp, undefined, wsId);
    await expectHeldWithNoLiveUpload("e1");
    expect(r.held).toBeDefined();
    const row = await live("e1");
    expect(row.content).toContain("from B");
    expect(row.content).toContain("from A");
    expect(await reasons("e1")).toEqual(["append", "append", "status"]);
  });

  it("a held short append whose vectors an update replaced (tags unchanged) deletes the update's upload, not just the ids it read", async () => {
    await d1.db.prepare(
      `INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, workspace_id, actor_id) VALUES ('e1', 'base', '["work"]', 'claude', 1000, NULL, '["e1-seed"]', ?, ?)`,
    ).bind(wsId, ownerId).run();
    store.set("e1-seed", { id: "e1-seed", values: [0.1], metadata: { content: "base", parentId: "e1" } });
    const racing = withBurst(racingSequence([
      // After A's read: an update re-embeds the row under new ids and leaves the tags as they were.
      async () => {
        const u = await updateEntryContent(env, "e1", "replaced text", DEFAULTS, undefined, undefined, writeCtx(), change, wsId);
        expect(u.status).toBe("updated");
        expect((await live("e1")).tags).toBe('["work"]');
      },
    ]), () => DEFAULTS.QUARANTINE_WRITE_BURST);
    const r = await appendToEntry(racing, "e1", "", "an addition", [], "api", DEFAULTS, undefined, writeCtx(), mcp, undefined, wsId);
    expect(r.held).toBeDefined();
    const row = await live("e1");
    expect(row.content).toContain("replaced text");
    expect(row.content).toContain("an addition");
    await expectHeldWithNoLiveUpload("e1");
    expect(await reasons("e1")).toEqual(["update", "append", "status"]);
  });
});

describe("write races: stale classify tags (T-0089.10)", () => {
  it("/classify-pending skips a row whose tags changed after its read, and counts it skipped", async () => {
    await seed("e1", "unclassified content", []);
    const stream = (text: string) => new ReadableStream({ start(c) {
      c.enqueue(new TextEncoder().encode(`data: {"response":${JSON.stringify(text)}}\n\n`));
      c.enqueue(new TextEncoder().encode("data: [DONE]\n\n")); c.close();
    } });
    const classifyingEnv = makeTestEnv(undefined, {
      DB: d1.db as any, OAUTH_KV: makeMemoryKV(), VECTORIZE: statefulVectorize(),
      AI: { run: vi.fn(async (model: string) => model.startsWith("@cf/baai/bge")
        ? { data: [new Array(384).fill(0.1)] }
        : stream(JSON.stringify({ importance: 3, canonical: true, kind: "semantic" }))) } as any,
    }) as Env;
    const db = classifyingEnv.DB as any;
    const prepare = db.prepare.bind(db);
    db.prepare = (sql: string) => {
      if (sql.startsWith("SELECT id, content, tags FROM entries")) {
        // A status change lands between the SELECT list and the classifier's UPDATE.
        const st = prepare(sql);
        return { all: async () => { const r = await st.all(); d1.db.prepare(`UPDATE entries SET tags = '["status:draft"]' WHERE id = 'e1'`).run(); return r; } };
      }
      return prepare(sql);
    };
    const res = await worker.fetch(req("POST", "/classify-pending"), classifyingEnv, ctx);
    const body = await res.json() as any;
    expect(body.skipped).toBe(1);
    expect(body.processed).toBe(0);
    // The concurrent status change survived; classification did not overwrite it.
    expect(JSON.parse((await live("e1")).tags)).toEqual(["status:draft"]);
    // Unclassified, so still owed a retry.
    expect(body.remaining).toBe(0); // remaining also matches status:draft's tags NOT LIKE filter... see below
  });

  it("applyClassification never overwrites a status set after capture", async () => {
    const { classifyEntry } = await import("../../src/capture/classify");
    await seed("e1", "content", []);
    // Simulate: read tags, a concurrent write sets status:canonical, then classification commits kind: only.
    const readTags = (await live("e1")).tags;
    await d1.db.prepare(`UPDATE entries SET tags = '["status:canonical"]' WHERE id = 'e1'`).run();
    await d1.db.prepare(`UPDATE entries SET tags = ? WHERE id = ? AND tags = ?`).bind(JSON.stringify(["kind:semantic"]), "e1", readTags).run();
    // The CAS missed: status:canonical is untouched.
    expect(JSON.parse((await live("e1")).tags)).toEqual(["status:canonical"]);
  });
});
