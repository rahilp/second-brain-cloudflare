/**
 * #484: marking digest sources must read rows in proportion to the sources, not the workspace.
 * Runs on real workerd D1, because node:sqlite does not report rows_read.
 */
import { afterAll, describe, expect, it } from "vitest";
import { openD1 } from "../eval/d1";
import { cleanTemp } from "../helpers/tmp";
import { makeTestEnv, makeMemoryKV } from "../helpers/make-env";
import { resetDatabaseInit, initializeDatabase } from "../../src/db/init";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { markSourcesRolledUp } from "../../src/compression/digest";
import { DEFAULTS } from "../../src/config";
import type { Env } from "../../src/env";

afterAll(cleanTemp);

const ENTRIES = 2000;
const SOURCES = 50;

describe("digest rollup rows_read on workerd D1", () => {
  it(`marks ${SOURCES} of ${ENTRIES} entries without reading the workspace`, async () => {
    const d1 = await openD1("workerd");
    try {
      resetDatabaseInit();
      const env = makeTestEnv(undefined, { DB: d1.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() }) as Env;
      await initializeDatabase(env);
      const workspaceId = (await ensureTenantBootstrap(env)).ownerPersonalWorkspaceId;
      await env.DB.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${ENTRIES - 1})
         INSERT INTO entries (id, content, tags, source, created_at, workspace_id)
         SELECT 'e-' || i, 'memory ' || i, '["work"]', 'api', i + 1, ? FROM n`,
      ).bind(workspaceId).run();

      const sources = Array.from({ length: SOURCES }, (_, k) => {
        const i = k * 40;
        return { id: `e-${i}`, content: `memory ${i}`, rowVersion: i + 1 };
      });
      // One source edited since the digest read it, one that moved to another workspace.
      await env.DB.prepare(`UPDATE entries SET updated_at = 999999 WHERE id = ?`).bind(sources[0].id).run();
      await env.DB.prepare(`UPDATE entries SET workspace_id = 'elsewhere' WHERE id = ?`).bind(sources[1].id).run();

      const reads: number[] = [];
      const db = env.DB;
      const metered = {
        prepare: (sql: string) => db.prepare(sql),
        batch: async (statements: D1PreparedStatement[]) => {
          const results = await db.batch(statements);
          reads.push(...results.map(r => r.meta.rows_read));
          return results;
        },
      } as unknown as Env["DB"];
      await markSourcesRolledUp({ ...env, DB: metered }, sources, "digest-1", workspaceId, DEFAULTS);

      expect(reads).toHaveLength(3);
      const [snapshot, mark, prune] = reads;
      console.log("digest rollup rows_read:", { snapshot, mark, prune });
      // Scanning the workspace read about 100,000 rows for each of the first two.
      for (const rows of [snapshot, mark, prune]) expect(rows).toBeLessThan(5_000);

      const expected = sources.slice(2).map(s => s.id).sort();
      const marked = await env.DB.prepare(`SELECT id FROM entries WHERE tags LIKE '%"rolled-up"%'`).all<{ id: string }>();
      expect(marked.results.map(r => r.id).sort()).toEqual(expected);
      const versions = await env.DB.prepare(`SELECT entry_id FROM entry_versions WHERE reason = 'rollup'`).all<{ entry_id: string }>();
      expect(versions.results.map(r => r.entry_id).sort()).toEqual(expected);
    } finally {
      await d1.close();
    }
  }, 60_000);
});
