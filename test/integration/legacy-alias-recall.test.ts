/**
 * End to end through recall (search.ts): the pre-4.2.1 tag spelling (`motion` for a
 * captured `#motion-idea`) boosts a row only when the person typed the hashtag. A
 * hyphenated tag the vocabulary fallback found in plain words (`ai-agents`) boosts
 * only rows carrying it exactly, as on origin/main.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { makeTestEnv, makeMemoryKV, makeVectorizeMock } from "../helpers/make-env";
import { restRecall, NOW } from "../helpers/explain-fixture";
import { resetDatabaseInit, initializeDatabase } from "../../src/db/init";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { DEFAULTS } from "../../src/config";
import type { Env } from "../../src/env";

const ROWS: [string, string, string[]][] = [
  ["legacy-ai", "Agents notes from last year", ["ai"]],
  ["exact-ai", "Agents notes this year", ["ai-agents"]],
  ["legacy-motion", "Motion sketch from last year", ["motion"]],
  ["exact-motion", "Motion sketch this year", ["motion-idea"]],
];

let sqlite: SqliteD1 | undefined;
afterEach(() => { sqlite?.close(); sqlite = undefined; vi.restoreAllMocks(); });

async function brain(): Promise<Env> {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  resetDatabaseInit();
  sqlite = makeSqliteD1();
  const env = makeTestEnv(undefined, {
    DB: sqlite.db as unknown as Env["DB"],
    OAUTH_KV: makeMemoryKV(),
    VECTORIZE: makeVectorizeMock({
      query: vi.fn().mockResolvedValue({
        matches: ROWS.map(([id, , tags]) => ({ id, score: 0.8, metadata: { parentId: id, isUpdate: false, created_at: NOW, tags } })),
      }),
    }),
  });
  await initializeDatabase(env);
  const roots = await ensureTenantBootstrap(env);
  for (const [id, content, tags] of ROWS) {
    await sqlite.db.prepare(
      `INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, workspace_id, actor_id, recall_count, importance_score)
       VALUES (?, ?, ?, 'api', ?, ?, '[]', ?, ?, 0, 0)`,
    ).bind(id, content, JSON.stringify(tags), NOW, NOW, roots.ownerPersonalWorkspaceId, roots.ownerUserId).run();
  }
  return env;
}

async function tagBoosts(query: string): Promise<Record<string, number>> {
  const body = await restRecall(await brain(), `query=${encodeURIComponent(query)}&topK=10&explain=1`);
  return Object.fromEntries(body.results.map((r: any) => [r.id, r.why.multipliers.tag_boost]));
}

const ONE_STEP = 1 + DEFAULTS.TAG_BOOST_STEP;

describe("recall: legacy hashtag spelling", () => {
  it("a typed #motion-idea boosts the legacy `motion` row and the current row one step each", async () => {
    const b = await tagBoosts("sketches #motion-idea");
    expect(b["legacy-motion"]).toBeCloseTo(ONE_STEP);
    expect(b["exact-motion"]).toBeCloseTo(ONE_STEP);
    expect(b["legacy-ai"]).toBe(1);
  });

  it("a vocabulary-inferred ai-agents (no #) boosts only the row tagged ai-agents, not the `ai` row", async () => {
    const b = await tagBoosts("notes about ai-agents");
    expect(b["exact-ai"]).toBeCloseTo(ONE_STEP);
    expect(b["legacy-ai"]).toBe(1);
  });

  it("a vocabulary-inferred motion-idea (no #) does not boost the `motion` row either", async () => {
    const b = await tagBoosts("sketches for motion-idea");
    expect(b["exact-motion"]).toBeCloseTo(ONE_STEP);
    expect(b["legacy-motion"]).toBe(1);
  });
});
