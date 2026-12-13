/**
 * POST /update and the MCP `update` tool must leave the database in the SAME state.
 *
 * They were two implementations of one operation, and the MCP copy — the path every
 * assistant client actually calls — quietly drifted (#289): it committed content against
 * stale vectors when an embed failed, never moved updated_at, never reset the staleness
 * tags, and never extracted hashtags. Every one of those is invisible from the
 * MCP side alone; each only reads as a bug next to what the route does with the same
 * input. Nothing compared them, so nothing failed.
 *
 * So this suite does not assert what update *should* write. It runs each scenario through
 * both callers against the same starting row and asserts the resulting rows and vectors are
 * identical — then, separately, pins the handful of facts that both must satisfy so a
 * change that breaks them in both places is still caught. Add a scenario to CASES and both
 * callers are covered by construction.
 *
 * Real workerd D1 through Miniflare, not test/helpers/d1-mock. The mock matches query
 * strings, so it cannot tell a row that was written from one that was not — which is
 * exactly the distinction the fail-closed path turns on — and it has diverged from
 * production in this repo before, in both directions.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { Miniflare } from "miniflare";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import worker from "../../src/index";
import { buildMcpServer } from "../../src/mcp/server";
import { requireIdentity } from "../../src/lib/identity";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import { makeAIMock, makeMemoryKV, makeVectorizeMock } from "../helpers/make-env";
import { req } from "../helpers/make-request";
import type { Env } from "../../src/env";
import { cleanTemp } from "../helpers/tmp";

afterAll(cleanTemp);

const ctx = { waitUntil: (_: Promise<unknown>) => {} } as unknown as ExecutionContext;

const ENTRY_ID = "x1";
/** Fixed, so the two runs of a scenario are byte-identical everywhere the code does not write. */
const SEEDED_AT = Date.parse("2024-01-17T00:00:00Z");

// ── The world both callers run against ──────────────────────────────────────────────────

/** Vectorize with real insert/upsert/delete semantics, so "what is indexed" is observable. */
function makeStatefulVectorize(seed: { id: string; content: string }[], overrides: Partial<VectorizeIndex> = {}) {
  const store = new Map<string, any>();
  // Real vectors name their entry in metadata.parentId (deleteEntryVectors checks it, T-0089.1.1).
  for (const v of seed) store.set(v.id, { id: v.id, values: [], metadata: { content: v.content, parentId: v.id.replace(/-chunk-\d+$/, "") } });
  const index = makeVectorizeMock({
    insert: vi.fn(async (vectors: any[]): Promise<any> => {
      for (const v of vectors) if (!store.has(v.id)) store.set(v.id, v);
      return { mutationId: "m" };
    }),
    upsert: vi.fn(async (vectors: any[]): Promise<any> => {
      for (const v of vectors) store.set(v.id, v);
      return { mutationId: "m" };
    }),
    deleteByIds: vi.fn(async (ids: string[]): Promise<any> => {
      for (const id of ids) store.delete(id);
      return { mutationId: "m" };
    }),
    getByIds: vi.fn(async (ids: string[]): Promise<any> => ids.filter(id => store.has(id)).map(id => store.get(id))),
    ...overrides,
  });
  return { store, index };
}

/** Workers AI that embeds normally, or refuses — a transient embed failure is one of these. */
function makeAI({ embedFails }: { embedFails: boolean }): Ai {
  if (!embedFails) return makeAIMock();
  return {
    run: vi.fn(async () => { throw new Error("AI binding overloaded"); }),
  } as unknown as Ai;
}

type World = {
  /** The entry as it exists before the update. */
  seed: {
    content: string;
    tags: string[];
    source?: string;
    vectorIds?: string[];
    createdAt?: number;
    updatedAt?: number | null;
  };
  /** What is in Vectorize before the update, keyed by vector id. */
  vectors?: { id: string; content: string }[];
  /** A single embed call fails, with the index itself healthy — #212's transient case. */
  embedFails?: boolean;
  /** describe() throws: Vectorize is not reachable at all — #270's keyword-only deployment. */
  vectorizeDown?: boolean;
  /** Retiring the orphaned vectors fails. Non-fatal: the content is already committed. */
  deleteFails?: boolean;
  /** A connected integration owns entries with this source, making them read-only. */
  connectedIntegration?: string;
};

// ── State capture ───────────────────────────────────────────────────────────────────────

type Snapshot = {
  row: Record<string, unknown> | null;
  vectors: { id: string; content: unknown }[];
  /** entry_versions rows, oldest first. */
  versions: Record<string, unknown>[];
};

/**
 * updated_at is Date.now(), so the two runs cannot produce the same number. Collapsing it
 * to a marker keeps the comparison meaningful while still failing when one caller writes it
 * and the other leaves it NULL — which is divergence (b), and the whole reason it is here.
 * Freshness is asserted separately, against the clock.
 */
function normalize(snapshot: Snapshot): Snapshot {
  // The caller's channel, the clock and the row id are the only fields that may differ between REST and MCP.
  const versions = snapshot.versions.map(({ id: _id, channel: _channel, created_at: _created, valid_from: _valid, meta, ...rest }) => {
    // event_id (round 4 re-review MAJOR) is minted fresh per call -- legitimately different
    // between the REST and MCP writes this test compares, same reasoning as updated_at below.
    let metaRest: unknown = meta;
    if (typeof meta === "string") {
      try {
        const { event_id: _e, ...m } = JSON.parse(meta) as Record<string, unknown>;
        metaRest = JSON.stringify(m);
      } catch { /* not JSON: leave as-is */ }
    }
    return { ...rest, meta: metaRest };
  });
  if (!snapshot.row) return { ...snapshot, versions };
  const row = { ...snapshot.row };
  if (typeof row.updated_at === "number") row.updated_at = "<written>";
  return { ...snapshot, row, versions };
}

describe("POST /update and the MCP update tool write identical state (#289)", () => {
  let mf: Miniflare;
  let d1: D1Database;

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } };",
      d1Databases: { DB: "update-parity" },
    });
    d1 = (await mf.getD1Database("DB")) as unknown as D1Database;
    // The real migration, so the columns under test are the ones production has —
    // updated_at in particular is a runtime ALTER that db/schema.sql does not carry.
    resetDatabaseInit();
    await initializeDatabase({ DB: d1 } as Env);
  }, 30_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  function makeEnv(world: World) {
    const { store, index } = makeStatefulVectorize(world.vectors ?? [], {
      ...(world.vectorizeDown ? { describe: vi.fn(async () => { throw new Error("no such index"); }) } : {}),
      ...(world.deleteFails ? { deleteByIds: vi.fn(async () => { throw new Error("delete failed"); }) } : {}),
    });
    const OAUTH_KV = makeMemoryKV();
    const env = {
      DB: d1,
      VECTORIZE: index,
      AI: makeAI({ embedFails: world.embedFails ?? world.vectorizeDown ?? false }),
      AUTH_TOKEN: "test-token",
      OAUTH_KV,
    } as unknown as Env;
    return { env, store, OAUTH_KV };
  }

  /**
   * A world, from scratch. Called once per caller, so the second run starts from exactly
   * the row the first one did rather than from what the first one left behind.
   */
  async function setUp(world: World) {
    const { env, store, OAUTH_KV } = makeEnv(world);
    // Provision tenancy BEFORE seeding so the seed lands in the owner's personal
    // workspace exactly like any post-bootstrap write — otherwise the first caller
    // in the file would get its row backfilled and later ones would not.
    const owner = await ownerOf(env);
    await d1.prepare(`DELETE FROM entries`).run();
    await d1.prepare(`DELETE FROM entry_versions`).run();
    if (world.connectedIntegration) {
      await OAUTH_KV.put(
        `integrations:${world.connectedIntegration}`,
        JSON.stringify({ provider: world.connectedIntegration, status: "connected", itemMap: {} }),
      );
    }
    const s = world.seed;
    await d1.prepare(
      `INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, recall_count, importance_score, workspace_id, actor_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 3, ?, ?)`,
    ).bind(
      ENTRY_ID,
      s.content,
      JSON.stringify(s.tags),
      s.source ?? "claude",
      s.createdAt ?? SEEDED_AT,
      s.updatedAt ?? null,
      JSON.stringify(s.vectorIds ?? [ENTRY_ID]),
      owner.personalWorkspaceId,
      owner.userId,
    ).run();
    return { env, store };
  }

  async function capture(store: Map<string, any>): Promise<Snapshot> {
    const row = await d1.prepare(`SELECT * FROM entries WHERE id = ?`).bind(ENTRY_ID).first();
    const versions = (await d1.prepare(`SELECT * FROM entry_versions WHERE entry_id = ? ORDER BY seq`).bind(ENTRY_ID).all()).results as Record<string, unknown>[];
    // Vector ids are minted per upload (T-0089.1.1): a fresh one is compared as `<entry>~<chunk>`, so two
    // callers that did the same thing produce the same snapshot; 3.7's ids stay as they are.
    const canon = (id: string) => id.replace(/:[0-9a-f]{8}:(\d+)$/, "~$1");
    const r = (row as Record<string, unknown> | null) ?? null;
    if (r && typeof r.vector_ids === "string") r.vector_ids = JSON.stringify((JSON.parse(r.vector_ids) as string[]).map(canon));
    return {
      versions,
      row: r,
      vectors: [...store.values()]
        .map(v => ({ id: canon(v.id as string), content: v.metadata?.content }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    };
  }

  /** POST /update, through the whole Worker. */
  async function viaHttp(world: World, content: string) {
    const { env, store } = await setUp(world);
    const res = await worker.fetch(req("POST", "/update", { body: { id: ENTRY_ID, content } }), env, ctx);
    const body = await res.json() as any;
    return { snapshot: await capture(store), status: res.status, reply: body.message ?? body.error ?? "" };
  }

  /** The owner identity, resolved exactly as the API handler does before building the server. */
  async function ownerOf(env: Env) {
    const request = req("POST", "/mcp");
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) throw new Error("owner failed to resolve");
    return auth;
  }

  /** The MCP `update` tool, through a real MCP client and transport. */
  async function viaMcp(world: World, content: string) {
    const { env, store } = await setUp(world);
    const server = buildMcpServer(env, ctx, await ownerOf(env));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "parity-client", version: "1.0.0" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      const result = await client.callTool({ name: "update", arguments: { id: ENTRY_ID, content } });
      const reply = (result.content as { type: string; text: string }[])[0]?.text ?? "";
      return { snapshot: await capture(store), reply };
    } finally {
      await client.close();
    }
  }

  // ── The scenarios ─────────────────────────────────────────────────────────────────────

  type Case = {
    name: string;
    world: World;
    content: string;
    /** Facts both callers must satisfy. Parity alone would pass if both were wrong. */
    expect: (snapshot: Snapshot) => void;
  };

  const tagsOf = (snapshot: Snapshot) => JSON.parse((snapshot.row!.tags as string) ?? "[]") as string[];

  const CASES: Case[] = [
    {
      name: "healthy re-index",
      world: { seed: { content: "I live in Berlin", tags: ["home"] }, vectors: [{ id: ENTRY_ID, content: "I live in Berlin" }] },
      content: "I live in Lisbon",
      expect: (s) => {
        expect(s.row!.content).toBe("I live in Lisbon");
        // The row lists one fresh upload holding the new text; the old vector is retired.
        expect(s.vectors).toEqual([{ id: `${ENTRY_ID}~0`, content: "I live in Lisbon" }]);
        expect(JSON.parse(s.row!.vector_ids as string)).toEqual([`${ENTRY_ID}~0`]);
      },
    },
    {
      name: "(b) staleness verdicts are cleared and updated_at moves",
      world: {
        seed: {
          content: "I live in Berlin",
          tags: ["home", "volatility:state", "stale:as-of"],
          updatedAt: SEEDED_AT,
        },
      },
      content: "I live in Lisbon",
      expect: (s) => {
        // The verdicts described the content that was just replaced. Left behind, recall
        // reports a seconds-old correction as years stale and hedges the answer built on it.
        expect(tagsOf(s)).toEqual(["home"]);
        // And a stationary updated_at leaves the row a permanent staleness-pass candidate,
        // so the tag comes straight back on the next nightly run.
        expect(s.row!.updated_at as number).toBeGreaterThan(Date.parse("2025-01-01T00:00:00Z"));
      },
    },
    {
      name: "(c) hashtags are extracted from the new content",
      world: { seed: { content: "I live in Berlin", tags: ["home"] } },
      content: "Moving to Lisbon #relocation",
      expect: (s) => {
        expect(s.row!.content).toBe("Moving to Lisbon");
        expect(tagsOf(s)).toEqual(["home", "relocation"]);
      },
    },
    {
      name: "(c) extraction keeps line breaks, list structure and fenced code blocks",
      world: { seed: { content: "old runbook", tags: ["ops"] } },
      content: "Runbook #deploy-notes\n\n1. drain\n2. deploy\n\n```sh\nnpm run deploy\n```\n\nTicket #4821",
      expect: (s) => {
        // A replacement keeps its shape: update uses the line-preserving extraction
        // (extractHashtagsKeepLines), so only the named #tokens are removed. Capture still
        // flattens to one line; update used to as well, which destroyed lists and code fences.
        //
        // `#deploy-notes` is one tag: a hyphen between word runs is part of the tag.
        //
        // `#4821` stays in the content and does NOT become a tag: a bare number is an issue
        // reference, and reading it as a tag produced rows carrying twenty numeric "tags"
        // from synced PR bodies (src/text/hashtags.ts).
        expect(s.row!.content).toBe("Runbook\n\n1. drain\n2. deploy\n\n```sh\nnpm run deploy\n```\n\nTicket #4821");
        expect(tagsOf(s)).toEqual(["ops", "deploy-notes"]);
      },
    },
    {
      name: "(c) a hashtag naming a Worker-owned marker stays in the content and mints no tag",
      world: { seed: { content: "old note", tags: ["work"] } },
      content: "Priya #owed-to-me the slides #conflict-held #rolled-up #user-edited #deck-review",
      expect: (s) => {
        // These markers flip commitment direction, hide rows from brief and penalise recall.
        // A hashtag is lifted after the reserved-tag guard, so the extractor refuses them itself.
        expect(s.row!.content).toBe("Priya #owed-to-me the slides #conflict-held #rolled-up #user-edited");
        expect(tagsOf(s)).toEqual(["work", "deck-review"]);
      },
    },
    {
      name: "(c) hashtags inside a fenced code block are code, not tags",
      world: { seed: { content: "old snippet", tags: ["c"] } },
      content: "Header #snippets\n\n```c\n#include <stdio.h>\nint  x = 1;\n```\n\n~~~css\n#main-nav { color: red; }\n~~~",
      expect: (s) => {
        expect(s.row!.content).toBe("Header\n\n```c\n#include <stdio.h>\nint  x = 1;\n```\n\n~~~css\n#main-nav { color: red; }\n~~~");
        expect(tagsOf(s)).toEqual(["c", "snippets"]);
      },
    },
    {
      name: "(c) a fence inside a list item or blockquote is code; links, URLs and longer tokens keep their #",
      world: { seed: { content: "old", tags: ["docs"] } },
      content: "- ```c\n  #include <stdio.h>\n  ```\n> ```css\n> #main-nav {}\n> ```\n"
        + "See [intro](#getting-started), https://a.example/p-#top, #co-opération and #status:canonical #after",
      expect: (s) => {
        expect(s.row!.content).toBe("- ```c\n  #include <stdio.h>\n  ```\n> ```css\n> #main-nav {}\n> ```\n"
          + "See [intro](#getting-started), https://a.example/p-#top, #co-opération and #status:canonical");
        expect(tagsOf(s)).toEqual(["docs", "after"]);
      },
    },
    {
      name: "(c) hashtags never push the person's tags past MAX_INPUT_TAGS: the overflow stays in the text",
      world: {
        seed: {
          content: "old release notes",
          // 62 of the person's own tags plus a Worker-owned one, which does not count.
          tags: ["home", ...Array.from({ length: 61 }, (_, i) => `t${i}`), "kind:semantic"],
        },
      },
      content: "Release notes #home #r1 #r2 #r3",
      expect: (s) => {
        // #home is already held (no new slot); #r1 and #r2 fill the entry to 64; #r3 stays as written,
        // so the dashboard, which re-sends every visible tag on edit, can still save this entry.
        expect(s.row!.content).toBe("Release notes #r3");
        const tags = tagsOf(s);
        expect(tags).toContain("r2");
        expect(tags).not.toContain("r3");
        expect(tags.filter(t => t !== "kind:semantic")).toHaveLength(64);
      },
    },
    {
      name: "a hashtag already held as a tag is not duplicated",
      world: { seed: { content: "Berlin flat", tags: ["home"] } },
      content: "Lisbon flat #home",
      expect: (s) => expect(tagsOf(s)).toEqual(["home"]),
    },
    {
      name: "content that is nothing but hashtags is kept verbatim",
      world: { seed: { content: "Berlin flat", tags: ["home"] } },
      content: "#lisbon",
      expect: (s) => {
        expect(s.row!.content).toBe("#lisbon");
        expect(tagsOf(s)).toEqual(["home", "lisbon"]);
      },
    },
    {
      name: "rolled-up is dropped: the digest marker it annotated is gone with the old content",
      world: { seed: { content: "Berlin flat\n\n[Digest: d9]", tags: ["home", "rolled-up"] } },
      content: "Lisbon flat",
      expect: (s) => {
        expect(tagsOf(s)).toEqual(["home"]);
        expect(s.row!.content).toBe("Lisbon flat");
      },
    },
    {
      name: "(a) a transient embed failure against a healthy index fails closed",
      world: {
        seed: { content: "I live in Berlin", tags: ["home"] },
        vectors: [{ id: ENTRY_ID, content: "I live in Berlin" }],
        embedFails: true,
      },
      content: "I live in Lisbon",
      expect: (s) => {
        // Committing here would leave D1 saying Lisbon and Vectorize saying Berlin, with a
        // non-empty vector_ids — so /vectorize-pending and /stats.unvectorized, which both
        // select vector_ids = '[]', would never see it and recall would answer Berlin forever.
        expect(s.row!.content).toBe("I live in Berlin");
        expect(s.row!.updated_at).toBeNull();
        expect(s.vectors).toEqual([{ id: ENTRY_ID, content: "I live in Berlin" }]);
      },
    },
    {
      name: "Vectorize unreachable commits keyword-only and keeps the old index",
      world: {
        seed: { content: "I live in Berlin", tags: ["home"] },
        vectors: [{ id: ENTRY_ID, content: "I live in Berlin" }],
        vectorizeDown: true,
      },
      content: "I live in Lisbon",
      expect: (s) => {
        // Keyword search reads entries.content, so the correction is still findable.
        expect(s.row!.content).toBe("I live in Lisbon");
        // The old vectors are the entry's only remaining semantic index — retiring them
        // would make it unsearchable rather than merely stale.
        expect(JSON.parse(s.row!.vector_ids as string)).toEqual([ENTRY_ID]);
        expect(s.vectors).toEqual([{ id: ENTRY_ID, content: "I live in Berlin" }]);
      },
    },
    {
      name: "a multi-chunk entry shrinking to one chunk retires every old vector",
      world: {
        seed: { content: "long original", tags: ["work"], vectorIds: [ENTRY_ID, `${ENTRY_ID}-chunk-1`] },
        vectors: [
          { id: ENTRY_ID, content: "long original" },
          { id: `${ENTRY_ID}-chunk-1`, content: "long original tail" },
        ],
      },
      content: "short replacement",
      expect: (s) => {
        // A fresh upload (per-upload ids, T-0089.1.1): both of 3.7's old vectors go, the new one stays.
        expect(s.vectors).toEqual([{ id: `${ENTRY_ID}~0`, content: "short replacement" }]);
        expect(JSON.parse(s.row!.vector_ids as string)).toEqual([`${ENTRY_ID}~0`]);
      },
    },
    {
      name: "a failed retirement of the orphaned vector does not undo the update",
      world: {
        seed: { content: "long original", tags: ["work"], vectorIds: [ENTRY_ID, `${ENTRY_ID}-chunk-1`] },
        vectors: [
          { id: ENTRY_ID, content: "long original" },
          { id: `${ENTRY_ID}-chunk-1`, content: "long original tail" },
        ],
        deleteFails: true,
      },
      content: "short replacement",
      expect: (s) => {
        // The new vectors are already in place, so the leftover orphan is a tidiness
        // problem, not a correctness one — rolling the content back would be worse.
        expect(s.row!.content).toBe("short replacement");
        expect(JSON.parse(s.row!.vector_ids as string)).toEqual([`${ENTRY_ID}~0`]);
      },
    },
    {
      name: "an entry owned by a connected integration is refused before anything is written",
      world: { seed: { content: "Synced page", tags: ["notion"], source: "notion" }, connectedIntegration: "notion" },
      content: "Hand-edited",
      expect: (s) => {
        expect(s.row!.content).toBe("Synced page");
        expect(s.row!.updated_at).toBeNull();
      },
    },
  ];

  it.each(CASES)("$name — both callers agree", async ({ world, content, expect: assertFacts }) => {
    const http = await viaHttp(world, content);
    const mcp = await viaMcp(world, content);

    expect(normalize(mcp.snapshot)).toEqual(normalize(http.snapshot));
    assertFacts(http.snapshot);
    assertFacts(mcp.snapshot);
  });

  it("a missing entry leaves both callers with nothing to write", async () => {
    const world: World = { seed: { content: "present", tags: [] } };

    const { env: httpEnv, store: httpStore } = await setUp(world);
    const res = await worker.fetch(req("POST", "/update", { body: { id: "nope", content: "x" } }), httpEnv, ctx);
    expect(res.status).toBe(404);
    const httpSnapshot = await capture(httpStore);

    const { env: mcpEnv, store: mcpStore } = await setUp(world);
    const server = buildMcpServer(mcpEnv, ctx, await ownerOf(mcpEnv));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "parity-client", version: "1.0.0" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    let reply = "";
    try {
      const result = await client.callTool({ name: "update", arguments: { id: "nope", content: "x" } });
      reply = (result.content as { type: string; text: string }[])[0]?.text ?? "";
    } finally {
      await client.close();
    }

    expect(reply).toMatch(/No memory found with ID: nope/);
    expect(normalize(await capture(mcpStore))).toEqual(normalize(httpSnapshot));
  });

  it("one version per successful update, none on reembed_failed; REST and MCP differ only in channel", async () => {
    const ok: World = { seed: { content: "I live in Berlin", tags: ["home"] }, vectors: [{ id: ENTRY_ID, content: "I live in Berlin" }] };
    const http = await viaHttp(ok, "I live in Lisbon");
    const mcp = await viaMcp(ok, "I live in Lisbon");
    expect(http.snapshot.versions).toHaveLength(1);
    expect(mcp.snapshot.versions).toHaveLength(1);
    expect(http.snapshot.versions[0]).toMatchObject({ seq: 1, reason: "update", channel: "rest", content: "I live in Berlin" });
    expect(mcp.snapshot.versions[0]).toMatchObject({ seq: 1, reason: "update", channel: "mcp", content: "I live in Berlin" });
    expect(mcp.snapshot.versions[0].actor_id).toBe(http.snapshot.versions[0].actor_id);

    const failing: World = { ...ok, embedFails: true };
    expect((await viaHttp(failing, "I live in Lisbon")).snapshot.versions).toEqual([]);
    expect((await viaMcp(failing, "I live in Lisbon")).snapshot.versions).toEqual([]);
  });

  // ── The replies, which are the one thing that legitimately differs ─────────────────────

  it("the MCP tool reports a failed re-index as a failure, not as a success", async () => {
    // It used to answer "Updated entry x1. Re-embedded as 0 vector(s)." on this path, which
    // reads as success and is what let a mis-indexed entry go unnoticed. The route already
    // 500s here; the tool now says the same thing in its own voice.
    const world: World = {
      seed: { content: "I live in Berlin", tags: ["home"] },
      vectors: [{ id: ENTRY_ID, content: "I live in Berlin" }],
      embedFails: true,
    };

    const http = await viaHttp(world, "I live in Lisbon");
    expect(http.status).toBe(500);
    expect(http.reply).toMatch(/The memory is unchanged/);

    const mcp = await viaMcp(world, "I live in Lisbon");
    expect(mcp.reply).not.toMatch(/^Updated entry/);
    expect(mcp.reply).toMatch(/The memory is unchanged/);
  });

  it("the MCP tool flags the keyword-only degrade instead of claiming a re-index", async () => {
    const mcp = await viaMcp(
      { seed: { content: "I live in Berlin", tags: ["home"] }, vectorizeDown: true },
      "I live in Lisbon",
    );
    expect(mcp.reply).toMatch(/Updated memory x1/);
    expect(mcp.reply).toMatch(/Search by meaning is unavailable/);
    expect(mcp.reply).toMatch(/wrangler vectorize create/);
  });

  it("the MCP tool still reports the vector count on the healthy path", async () => {
    const mcp = await viaMcp({ seed: { content: "I live in Berlin", tags: ["home"] } }, "I live in Lisbon");
    expect(mcp.reply).toBe("Updated entry x1. Re-embedded as 1 vector(s).");
  });
});
