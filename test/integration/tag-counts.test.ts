import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeBrief } from "../../src/brief/compute";
import { DEFAULTS } from "../../src/config";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import type { Env } from "../../src/env";
import type { Identity } from "../../src/lib/identity";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import type { ProjectRow } from "../../src/projects/registry";
import { handleAdminRoutes } from "../../src/routes/admin";
import { cachedTagCounts } from "../../src/tags/counts";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { req } from "../helpers/make-request";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";

describe("cached tag counts (#490)", () => {
  let sq: SqliteD1;
  let env: Env;
  let auth: Identity;
  const now = Date.now();

  beforeEach(async () => {
    sq = makeSqliteD1();
    resetDatabaseInit();
    env = makeTestEnv(undefined, { DB: sq.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() });
    await initializeDatabase(env);
    const roots = await ensureTenantBootstrap(env);
    auth = {
      userId: roots.ownerUserId, role: "admin", personalWorkspaceId: roots.ownerPersonalWorkspaceId,
      companyWorkspaceIds: [roots.companyWorkspaceId], defaultShare: "",
    };
  });

  afterEach(() => { vi.restoreAllMocks(); sq.close(); });

  async function add(id: string, tags: string[], workspace = auth.personalWorkspaceId, created = now) {
    await env.DB.prepare(`INSERT INTO entries (id, content, tags, source, created_at, vector_ids, workspace_id, actor_id)
      VALUES (?, 'memory', ?, 'api', ?, '[]', ?, ?)`)
      .bind(id, JSON.stringify(tags), created, workspace, auth.userId).run();
  }

  async function stats() {
    const request = req("GET", "/stats");
    const response = await handleAdminRoutes(request, new URL(request.url), env, {} as ExecutionContext);
    expect(response?.status).toBe(200);
    return await response!.json() as {
      count: number; unclassified: number; top_tags: string[];
      digest_candidates: { tag: string; count: number }[];
    };
  }

  it("keys the brief by current membership and expanded project aliases", async () => {
    await add("a", ["personal", "kind:semantic", "123"]);
    await add("b", ["team"], auth.companyWorkspaceIds[0]);
    const project: ProjectRow = {
      id: "demo", workspace_id: auth.personalWorkspaceId, name: "Demo", description: "",
      status: "active", aliases: ["team"], created_at: now, updated_at: null,
    };
    const personal = { tag: "personal", count: 1 };
    const team = { tag: "team", count: 1 };
    expect((await computeBrief(env, auth, true)).topics).toEqual(expect.arrayContaining([personal, team]));
    expect((await computeBrief(env, auth, true, [project])).topics).toEqual([team]);
    expect((await computeBrief(env, auth, true, [{ ...project, aliases: ["personal"] }])).topics).toEqual([personal]);
    expect((await computeBrief(env, { ...auth, companyWorkspaceIds: [] }, true)).topics).toEqual([personal]);
  });

  it("drops a newly digested tag on the next /stats read while counts are cached", async () => {
    for (let i = 0; i < 11; i++) await add(`source-${i}`, ["work"]);
    const candidates = [{ tag: "work", count: 11 }];
    expect((await stats()).digest_candidates).toEqual(candidates);

    await add("private", ["work", "synthesized"], "other-workspace");
    expect((await stats()).digest_candidates).toEqual(candidates);

    await add("digest", ["work", "synthesized"]);
    await env.DB.prepare(`UPDATE entries SET tags = '["work","rolled-up"]' WHERE id LIKE 'source-%'`).run();
    expect((await stats()).digest_candidates).toEqual([]);
  });

  it("keeps repair counts live and ages topics out of the week even if KV retains an expired value", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    await add("a", ["older", "123", "kind:semantic"], auth.personalWorkspaceId, now - 7 * 86400000 + 60000);
    expect(await stats()).toMatchObject({ count: 1, top_tags: ["older"], unclassified: 0 });
    expect((await computeBrief(env, auth, true)).topics).toEqual([{ tag: "older", count: 1 }]);
    await add("b", ["fresh"]);
    expect(await stats()).toMatchObject({ count: 2, top_tags: ["older"], unclassified: 1 });
    const hour = 60 * 60 * 1000;
    clock.mockReturnValue(now + hour - 1);
    expect((await stats()).top_tags).toEqual(["older"]);
    expect((await computeBrief(env, auth, true)).topics).toEqual([{ tag: "older", count: 1 }]);
    clock.mockReturnValue(now + hour);
    expect((await computeBrief(env, auth, true)).topics).toEqual([{ tag: "fresh", count: 1 }]);
    expect((await stats()).top_tags.sort()).toEqual(["fresh", "older"]);
  });

  it("caches empty panels and separates stats when eligibility changes", async () => {
    const scope = { clause: "workspace_id = ?", bindings: ["a"] };
    const load = vi.fn(async () => ({ topics: [], digestCandidates: [] }));
    await cachedTagCounts(env, scope, { stats: DEFAULTS }, load);
    await cachedTagCounts(env, scope, { stats: DEFAULTS }, load);
    expect(load).toHaveBeenCalledTimes(1);
    await cachedTagCounts(env, scope, { stats: { ...DEFAULTS, COMPRESSION_MIN_RECALL: 5 } }, load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("falls back on bad or unavailable KV and still propagates query errors", async () => {
    const scope = { clause: "workspace_id = ?", bindings: ["a"] };
    const data = { topics: [{ tag: "real", count: 1 }] };
    const load = vi.fn(async () => data);
    vi.spyOn(env.OAUTH_KV, "get").mockResolvedValueOnce({ at: Date.now(), data: { topics: [null] } } as never)
      .mockRejectedValue(new Error("offline"));
    vi.spyOn(env.OAUTH_KV, "put").mockRejectedValue(new Error("rate limited"));
    expect(await cachedTagCounts(env, scope, "brief", load)).toEqual(data);
    expect(await cachedTagCounts(env, scope, "brief", load)).toEqual(data);
    load.mockRejectedValueOnce(new Error("D1 failed"));
    await expect(cachedTagCounts(env, scope, "brief", load)).rejects.toThrow("D1 failed");
  });
});
