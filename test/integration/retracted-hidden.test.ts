/**
 * SB-71: after a forget or Wrong, hide untrusted system digests and pending insights
 * tagged retracted-source. Trusted and user-written dependents stay visible.
 * Uses a real rolled-up source and a synthesized digest, not an unlinked fixture.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import worker from "../../src/index";
import { makeTrashEnv, type TrashEnv } from "../helpers/trash-env";
import { makeVectorizeMock } from "../helpers/make-env";
import { req } from "../helpers/make-request";
import { applyStatus, forgetEntry } from "../../src/capture/lifecycle";
import { compressTag } from "../../src/compression/digest";
import { runNightlyCompression } from "../../src/compression/nightly";
import { recallEntries } from "../../src/recall/search";
import { buildMcpServer } from "../../src/mcp/server";
import { resolveIdentityFromToken } from "../../src/lib/identity";
import { resolveEntryAction, applyInsightResolution } from "../../src/memory/actions";
import { restoreEntry, getTrashedEntry } from "../../src/memory/trash";
import { revertEntry } from "../../src/memory/undo";
import { readAgentBrief } from "../../src/brief/compute";
import { captureEntry } from "../../src/capture/entry";
import { appendToEntry, updateEntryContent } from "../../src/capture/store";
import { createMember } from "../../src/lib/team-admin";
import { runWeeklyInsights } from "../../src/insight/weekly";
import { DEFAULTS, resolveConfig } from "../../src/config";
import { DIGEST_RETIRED_TAG, RETRACTED_SOURCE_TAG, retireLegacyHiddenDigests } from "../../src/memory/validity";
import { tagsAfterWrite } from "../../src/memory/stale";
import { parseTags } from "../../src/entries/import";
import type { Identity } from "../../src/lib/identity";
import type { Env } from "../../src/env";

const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); } } as unknown as ExecutionContext;
const TAG = "ledger";
const DIGEST_TEXT = "Ledger work covers invoices, payroll, and the quarterly close.";
const OLD = Date.now() - 200 * 24 * 3600 * 1000;

let t: TrashEnv;
afterEach(async () => { await Promise.allSettled(pending.splice(0)); t?.close(); });

function makeSseStream(response: string) {
  return new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(`data: {"response":${JSON.stringify(response)}}\n\n`));
      c.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
      c.close();
    },
  });
}

function digestAI(text = DIGEST_TEXT) {
  return {
    run: vi.fn().mockImplementation(async (model: string, opts: any) => {
      if (String(model).startsWith("@cf/baai/bge")) return { data: [new Array(384).fill(0.1)] };
      if (opts?.stream) return makeSseStream(text);
      return { response: "3" };
    }),
  } as unknown as Ai;
}

const ws = () => t.roots.ownerPersonalWorkspaceId;
const change = () => ({ actorId: t.roots.ownerUserId, channel: "rest" as const });
const owner = (): Identity => ({
  userId: t.roots.ownerUserId, role: "admin", personalWorkspaceId: ws(),
  companyWorkspaceIds: [t.roots.companyWorkspaceId], defaultShare: "",
});
const tagsOf = async (id: string) => JSON.parse((await t.one<any>(`SELECT tags FROM entries WHERE id = ?`, id))!.tags) as string[];
const contentOf = async (id: string) => (await t.one<any>(`SELECT content FROM entries WHERE id = ?`, id))!.content as string;

async function mcp(name: string, args: Record<string, unknown> = {}): Promise<string> {
  const identity = (await resolveIdentityFromToken("test-token", t.env))!;
  const server = buildMcpServer(t.env, ctx, identity);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "retracted-hidden", version: "1" });
  await Promise.all([client.connect(ct), server.connect(st)]);
  try {
    const result = await client.callTool({ name, arguments: args });
    return (result.content as { text?: string }[])[0]?.text ?? "";
  } finally {
    await client.close();
    await server.close();
  }
}

async function recallIds(query: string, extra: { hops?: number; asOf?: number } = {}): Promise<string[]> {
  const identity = (await resolveIdentityFromToken("test-token", t.env))!;
  const { matches } = await recallEntries(
    { query, topK: 20, hops: extra.hops, synthesize: false },
    t.env, ctx, DEFAULTS, { identity, asOf: extra.asOf },
  );
  return matches.map(m => m.id);
}

function seedSources(n: number, prefix = "src") {
  for (let i = 0; i < n; i++) {
    t.seed(`${prefix}${i}`, {
      content: `Ledger invoice payroll close note ${i} about quarterly books.`,
      tags: JSON.stringify([TAG]),
      source: "api",
      created_at: OLD + i,
      updated_at: OLD + i,
      importance_score: 0,
      recall_count: 0,
      actor_id: t.roots.ownerUserId,
    });
  }
}

async function buildDigest(n: number): Promise<string> {
  seedSources(n);
  const r = await compressTag(TAG, t.env, ctx, { workspaceIds: [ws()] });
  expect(r.synthesizedId).toBeTruthy();
  return r.synthesizedId!;
}

async function envReady(vectorize?: VectorizeIndex) {
  t = await makeTrashEnv({ AI: digestAI(), ...(vectorize ? { VECTORIZE: vectorize } : {}) });
}

async function forget(id: string) {
  return forgetEntry(id, t.env, change(), { reason: "forget", config: await resolveConfig(t.env), purge: false }, ws());
}

async function wrong(id: string) {
  return applyStatus(id, "deprecated", t.env, change(), DEFAULTS, ws());
}

async function leaveWrong(id: string) {
  return applyStatus(id, "canonical", t.env, change(), DEFAULTS, ws());
}

describe("hidden retracted system entries", () => {
  it("hides an untrusted digest after forget or Wrong, including Delete forever", async () => {
    await envReady();
    const digestId = await buildDigest(12);
    expect(await recallIds("Ledger invoice payroll")).toContain(digestId);

    await forget("src0");
    expect(await tagsOf(digestId)).toContain(RETRACTED_SOURCE_TAG);
    expect(await tagsOf(digestId)).toContain(DIGEST_RETIRED_TAG);
    expect(await recallIds("Ledger invoice payroll")).not.toContain(digestId);

    const nonce = (await t.one<{ nonce: string }>(`SELECT nonce FROM entries_trash WHERE id = 'src0'`))!.nonce;
    const gone = await worker.fetch(req("POST", "/forget", { body: { id: "src0", permanent: true, confirm: "src0", nonce } }), t.env, ctx);
    expect(gone.status).toBe(200);
    expect(await recallIds("Ledger invoice payroll")).not.toContain(digestId);
    t.close();

    await envReady();
    const digest2 = await buildDigest(12);
    await wrong("src0");
    expect(await tagsOf(digest2)).toContain(RETRACTED_SOURCE_TAG);
    expect(await tagsOf(digest2)).toContain(DIGEST_RETIRED_TAG);
    expect(await recallIds("Ledger invoice payroll")).not.toContain(digest2);
  });

  it("keeps the digest out of hops recall when the evidence slot would otherwise restore it", async () => {
    const matches = Array.from({ length: 12 }, (_, i) => ({ id: `src${i}`, score: 0.9 - i * 0.01, metadata: { parentId: `src${i}` } }));
    await envReady(makeVectorizeMock({
      query: vi.fn().mockImplementation(async () => ({ matches: [...matches, { id: "pending", score: 0.99, metadata: { parentId: "pending" } }] })),
    }));
    const digestId = await buildDigest(12);
    (t.env.VECTORIZE.query as any).mockImplementation(async () => ({
      matches: [{ id: digestId, score: 0.99, metadata: { parentId: digestId } }, ...matches],
    }));
    expect(await recallIds("Ledger invoice payroll", { hops: 2 })).toContain(digestId);
    await forget("src0");
    expect(await recallIds("Ledger invoice payroll", { hops: 2 })).not.toContain(digestId);
    // Digest-only wording: hydration drops the hidden row, so a hops fallback
    // that skipped the hide check would put it back from the candidate signal.
    expect(await recallIds(DIGEST_TEXT, { hops: 2 })).not.toContain(digestId);
  });

  it("keeps Trusted retracted-source entries, including a confirmed insight, visible with the warning and in the queue", async () => {
    await envReady();
    t.seed("src", { content: "Ledger source note about invoices.", tags: JSON.stringify([TAG]) });
    t.seed("insight", { content: "Confirmed insight about ledger invoices.", tags: JSON.stringify(["auto-insight"]), source: "system", actor_id: "" });
    t.seed("trusted", { content: "Trusted ledger summary.", tags: JSON.stringify(["synthesized", TAG, "status:canonical"]), source: "system", actor_id: "" });
    t.sqlite.db.prepare(`INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id) VALUES ('e1', 'insight', 'src', 'drawn_from', 1, 'system', '{}', 1, 1, ?)`).bind(ws()).run();
    const insightRow = await t.one<any>(`SELECT * FROM entries WHERE id = 'insight'`);
    await applyInsightResolution(t.env, ctx, change(), [insightRow], 1, "confirm");
    t.sqlite.db.prepare(`UPDATE entries SET content = content || '\n\n[Digest: trusted]' WHERE id = 'src'`).run();
    t.sqlite.db.prepare(`UPDATE entries SET tags = '["rolled-up","ledger"]' WHERE id = 'src'`).run();

    await forget("src");
    expect(await tagsOf("insight")).toContain(RETRACTED_SOURCE_TAG);
    expect(await tagsOf("trusted")).toContain(RETRACTED_SOURCE_TAG);
    const ids = await recallIds("Confirmed insight ledger");
    expect(ids).toContain("insight");
    expect(await recallIds("Trusted ledger summary")).toContain("trusted");
    const recallText = await mcp("recall", { query: "Trusted ledger summary" });
    expect(recallText).toContain("trusted");
    expect(recallText).toMatch(/retracted|verify before asserting|Needs a check/i);
    const stale = await (await worker.fetch(req("GET", "/stale"), t.env, ctx)).json() as any;
    const staleIds = (stale.entries ?? stale.items ?? stale.rows ?? []).map((r: any) => r.id);
    expect(staleIds).toEqual(expect.arrayContaining(["insight", "trusted"]));
  });

  it("hides a pending flagged insight from the agent brief and keeps it in the dashboard queue", async () => {
    await envReady();
    t.seed("src", { content: "Ledger source for a pending insight." });
    t.seed("insight", { content: "Pending insight about the ledger source.", tags: JSON.stringify(["auto-insight"]), source: "system", actor_id: "" });
    t.sqlite.db.prepare(`INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id) VALUES ('e1', 'insight', 'src', 'drawn_from', 1, 'system', '{}', 1, 1, ?)`).bind(ws()).run();
    await forget("src");
    expect(await tagsOf("insight")).toContain(RETRACTED_SOURCE_TAG);
    const brief = await readAgentBrief(t.env, owner(), { parts: ["insights"] });
    expect(brief.insights?.items.map(i => i.id) ?? []).not.toContain("insight");
    const patterns = await (await worker.fetch(req("GET", "/patterns"), t.env, ctx)).json() as any;
    const ids = (patterns.patterns ?? patterns.entries ?? patterns.items ?? []).map((p: any) => p.id);
    expect(ids).toContain("insight");
  });

  it("keeps user-authored and user Trusted caused_by dependents visible with the warning", async () => {
    await envReady();
    t.seed("src", { content: "Ledger source that caused later notes." });
    t.seed("note", { content: "User note caused by the ledger source.", tags: JSON.stringify(["status:draft"]) });
    t.seed("canon", { content: "User trusted note caused by the ledger source.", tags: JSON.stringify(["status:canonical"]) });
    t.sqlite.db.prepare(`INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id) VALUES ('e1', 'note', 'src', 'caused_by', 1, 'explicit', '{}', 1, 1, ?)`).bind(ws()).run();
    t.sqlite.db.prepare(`INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id) VALUES ('e2', 'canon', 'src', 'caused_by', 1, 'explicit', '{}', 1, 1, ?)`).bind(ws()).run();
    await forget("src");
    expect(await tagsOf("note")).toContain(RETRACTED_SOURCE_TAG);
    expect(await tagsOf("canon")).toContain(RETRACTED_SOURCE_TAG);
    expect(await recallIds("User note caused by the ledger")).toContain("note");
    expect(await recallIds("User trusted note caused")).toContain("canon");
    const text = await mcp("recall", { query: "User trusted note caused" });
    expect(text).toContain("canon");
    expect(text).toMatch(/retracted|verify before asserting/i);
  });

  it("keeps the retired digest hidden after restore, leaving Wrong, undo, and Keep", async () => {
    await envReady();
    const digestId = await buildDigest(12);
    await forget("src0");
    expect(await recallIds("Ledger invoice payroll")).not.toContain(digestId);
    const trashed = (await getTrashedEntry(t.env, undefined, "src0"))!;
    await restoreEntry(t.env, trashed, change(), DEFAULTS);
    expect(await tagsOf(digestId)).toContain(DIGEST_RETIRED_TAG);
    expect(await recallIds("Ledger invoice payroll")).not.toContain(digestId);
    t.close();

    await envReady();
    const digest2 = await buildDigest(12);
    await wrong("src0");
    expect(await recallIds("Ledger invoice payroll")).not.toContain(digest2);
    await leaveWrong("src0");
    expect(await tagsOf(digest2)).toContain(DIGEST_RETIRED_TAG);
    expect(await recallIds("Ledger invoice payroll")).not.toContain(digest2);
    t.close();

    await envReady();
    const digest3 = await buildDigest(12);
    await wrong("src0");
    const undone = await revertEntry(t.env, owner(), "src0", change(), DEFAULTS, undefined, ws());
    expect(undone.status).toBe("reverted");
    expect(await tagsOf("src0")).not.toContain("rolled-up");
    expect(await contentOf("src0")).not.toContain(`[Digest: ${digest3}]`);
    expect(await tagsOf(digest3)).toContain(DIGEST_RETIRED_TAG);
    expect(await recallIds("Ledger invoice payroll")).not.toContain(digest3);
    t.close();

    await envReady();
    const digest4 = await buildDigest(12);
    await forget("src0");
    const kept = await resolveEntryAction(t.env, ctx, owner(), digest4, "still_true", undefined, change());
    expect(kept).toMatchObject({ ok: false, error: expect.stringMatching(/replaced/) });
    expect(await tagsOf(digest4)).toContain(DIGEST_RETIRED_TAG);
    expect(await recallIds("Ledger invoice payroll")).not.toContain(digest4);
  });

  it("still shows the retired digest on GET /list, /entry and /export, but not GET /stale", async () => {
    await envReady();
    const digestId = await buildDigest(12);
    await forget("src0");
    const list = await (await worker.fetch(req("GET", "/list?n=50"), t.env, ctx)).json() as any;
    const listIds = (Array.isArray(list) ? list : list.entries ?? []).map((r: any) => r.id);
    expect(listIds).toContain(digestId);
    const stale = await (await worker.fetch(req("GET", "/stale"), t.env, ctx)).json() as any;
    expect((stale.entries ?? stale.items ?? stale.rows ?? []).map((r: any) => r.id)).not.toContain(digestId);
    const entry = await (await worker.fetch(req("GET", `/entry?id=${digestId}`), t.env, ctx)).json() as any;
    expect(entry.id ?? entry.entry?.id).toBe(digestId);
    const exported = await (await worker.fetch(req("GET", "/export"), t.env, ctx)).json() as any;
    expect((exported.entries ?? []).map((r: any) => r.id)).toContain(digestId);
  });

  it("leaves as-of recall unchanged and does not hide an unflagged digest", async () => {
    await envReady();
    const digestId = await buildDigest(12);
    expect(await recallIds("Ledger invoice payroll")).toContain(digestId);
    await forget("src0");
    expect(await recallIds("Ledger invoice payroll")).not.toContain(digestId);
    const asOf = await recallIds("Ledger invoice payroll", { asOf: Date.now() });
    expect(asOf).toContain(digestId);
  });

  it("does not use hidden entries for new digests or insights, and does not let them block captures", async () => {
    await envReady(makeVectorizeMock({
      query: vi.fn().mockResolvedValue({ matches: [] }),
    }));
    const digestId = await buildDigest(12);
    await forget("src0");
    t.sqlite.db.prepare(`UPDATE entries SET created_at = ? WHERE id = ?`).bind(OLD, digestId).run();

    const nightly = await runNightlyCompression(t.env, ctx, ws());
    const digestRows = await t.all<any>(`SELECT id FROM entries WHERE tags LIKE '%"synthesized"%' AND tags NOT LIKE '%"digest-retired"%'`);
    expect(nightly.digestsWritten).toBe(1);
    expect(digestRows).toHaveLength(1);
    expect(digestRows[0].id).not.toBe(digestId);

    t.seed("live-a", { content: "Decision: price tier flat at nine dollars a month for predictable billing.", created_at: OLD, updated_at: OLD, tags: JSON.stringify(["pricing"]) });
    t.seed("live-b", { content: "Decision: move tier to usage-based billing instead of flat pricing.", created_at: OLD + 90 * 86400000, updated_at: OLD + 90 * 86400000, tags: JSON.stringify(["pricing"]) });
    const [hidA, hidB] = ["live-a", digestId].sort();
    t.sqlite.db.prepare(`INSERT INTO insight_candidates (id, a_id, b_id, similarity, gap_ms, score, signal, status, created_at) VALUES ('c-hid', ?, ?, 0.9, 1000, 0.99, 'vector', 'pending', ?)`).bind(hidA, hidB, Date.now()).run();
    t.sqlite.db.prepare(`INSERT INTO insight_candidates (id, a_id, b_id, similarity, gap_ms, score, signal, status, created_at) VALUES ('c-live', 'live-a', 'live-b', 0.9, 1000, 0.9, 'vector', 'pending', ?)`).bind(Date.now()).run();
    const prompts: string[] = [];
    (t.env.AI.run as any).mockImplementation(async (model: string, opts: any) => {
      const prompt = String(opts?.messages?.[0]?.content ?? "");
      prompts.push(prompt);
      if (String(model).startsWith("@cf/baai/bge")) return { data: [new Array(384).fill(0.1)] };
      if (prompt.includes("Memory A:")) return makeSseStream('{"insight": true, "shape": "contradiction", "text": "The predictable nine dollars price gave way once the plan moved to usage-based billing."}');
      if (opts?.stream) return makeSseStream(DIGEST_TEXT);
      return { response: "3" };
    });
    await runWeeklyInsights(t.env, ctx);
    const insight = await t.all<any>(`SELECT id, content FROM entries WHERE tags LIKE '%"auto-insight"%'`);
    expect(insight.length).toBeGreaterThan(0);
    expect(insight.every(r => !String(r.content).includes(DIGEST_TEXT))).toBe(true);
    expect(prompts.some(p => p.includes(DIGEST_TEXT))).toBe(false);

    (t.env.VECTORIZE.query as any).mockResolvedValue({ matches: [{ id: digestId, score: 0.99, metadata: { parentId: digestId } }] });
    const before = await t.all<any>(`SELECT id FROM entries`);
    const captured = await captureEntry(DIGEST_TEXT, ["fresh"], "api", t.env, ctx, DEFAULTS, { workspaceId: ws(), actorId: t.roots.ownerUserId });
    expect(captured.status).toBe("stored");
    expect((await t.one<any>(`SELECT content FROM entries WHERE id = ?`, digestId))!.content).toContain(DIGEST_TEXT);
    expect((await t.all<any>(`SELECT id FROM entries`)).length).toBe(before.length + 1);
  });

  it("releases remaining sources and rebuilds a digest without the retracted memory", async () => {
    await envReady();
    const digestId = await buildDigest(12);
    await forget("src0");
    expect(await recallIds("Ledger invoice payroll")).not.toContain(digestId);
    for (let i = 1; i < 12; i++) {
      expect(await tagsOf(`src${i}`)).not.toContain("rolled-up");
      expect(await contentOf(`src${i}`)).not.toContain(`[Digest: ${digestId}]`);
      expect(await recallIds(`Ledger invoice payroll close note ${i}`)).toContain(`src${i}`);
    }
    t.sqlite.db.prepare(`UPDATE entries SET recall_count = 0`).run();
    t.sqlite.db.prepare(`UPDATE entries SET created_at = ? WHERE tags LIKE '%"synthesized"%'`).bind(OLD).run();
    const prompts: string[] = [];
    (t.env.AI.run as any).mockImplementation(async (model: string, opts: any) => {
      prompts.push(String(opts?.messages?.[0]?.content ?? ""));
      if (String(model).startsWith("@cf/baai/bge")) return { data: [new Array(384).fill(0.1)] };
      if (opts?.stream) return makeSseStream(DIGEST_TEXT);
      return { response: "3" };
    });
    const rebuilt = await compressTag(TAG, t.env, ctx, { workspaceIds: [ws()] });
    expect(rebuilt.synthesizedId).toBeTruthy();
    expect(rebuilt.synthesizedId).not.toBe(digestId);
    expect(await contentOf("src1")).toContain(`[Digest: ${rebuilt.synthesizedId}]`);
    expect(await t.one(`SELECT id FROM entries WHERE id = 'src0'`)).toBeNull();
    expect(prompts.some(p => p.includes("Ledger invoice payroll close note 0"))).toBe(false);
  });

  it("builds no new digest when 10 eligible sources remain, and those sources stay recallable", async () => {
    await envReady();
    const digestId = await buildDigest(11);
    await forget("src0");
    expect(await recallIds("Ledger invoice payroll")).not.toContain(digestId);
    for (let i = 1; i < 11; i++) {
      expect(await tagsOf(`src${i}`)).not.toContain("rolled-up");
      expect(await recallIds(`Ledger invoice payroll close note ${i}`)).toContain(`src${i}`);
    }
    t.sqlite.db.prepare(`UPDATE entries SET recall_count = 0`).run();
    t.sqlite.db.prepare(`UPDATE entries SET created_at = ? WHERE tags LIKE '%"synthesized"%'`).bind(OLD).run();
    const nightly = await runNightlyCompression(t.env, ctx, ws());
    expect(nightly.digestsWritten).toBe(0);
    const synth = await t.all<any>(`SELECT id FROM entries WHERE tags LIKE '%"synthesized"%'`);
    expect(synth.map(r => r.id)).toEqual([digestId]);
  });

  it("does not write the rebuilt digest into the hidden row", async () => {
    await envReady();
    const digestId = await buildDigest(12);
    await forget("src0");
    t.sqlite.db.prepare(`UPDATE entries SET created_at = ? WHERE id = ?`).bind(OLD, digestId).run();
    const rebuilt = await compressTag(TAG, t.env, ctx, { workspaceIds: [ws()] });
    expect(rebuilt.synthesizedId).toBeTruthy();
    expect(rebuilt.synthesizedId).not.toBe(digestId);
    expect(await tagsOf(digestId)).toContain(DIGEST_RETIRED_TAG);
    const hidden = await t.one<any>(`SELECT content FROM entries WHERE id = ?`, digestId);
    expect(hidden.content).toContain(DIGEST_TEXT);
  });

  it("hides the digest from MCP list_recent, connections and digest, but GET /list still returns it", async () => {
    await envReady();
    const digestId = await buildDigest(12);
    t.sqlite.db.prepare(`INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id) VALUES ('lnk', 'src1', ?, 'relates_to', 1, 'explicit', '{}', 1, 1, ?)`).bind(digestId, ws()).run();
    expect(await mcp("list_recent", { n: 50 })).toContain(digestId);
    await forget("src0");
    expect(await mcp("list_recent", { n: 50 })).not.toContain(digestId);
    expect(await mcp("connections", { id: "src1" })).not.toContain(digestId);
    expect(await mcp("digest", { tag: TAG })).toMatch(/No digest yet/);
    const list = await (await worker.fetch(req("GET", "/list?n=50"), t.env, ctx)).json() as any;
    const listIds = (Array.isArray(list) ? list : list.entries ?? []).map((r: any) => r.id);
    expect(listIds).toContain(digestId);
  });

  it("keeps a released source's history, get(version), and as-of text readable", async () => {
    await envReady();
    const digestId = await buildDigest(12);
    const original = await contentOf("src1");
    expect(original).toContain(`[Digest: ${digestId}]`);
    await new Promise(r => setTimeout(r, 25));
    const before = Date.now();
    await new Promise(r => setTimeout(r, 25));
    await forget("src0");
    const history = await mcp("history", { id: "src1" });
    expect(history).not.toMatch(/version claims|VersionChainError|failed/i);
    const versions = await t.all<any>(`SELECT seq, content, prior_length FROM entry_versions WHERE entry_id = 'src1' ORDER BY seq`);
    const release = versions.find(v => v.content != null);
    expect(release).toBeTruthy();
    expect(release.content).toBe(original);
    const got = await mcp("get", { id: "src1", version: release.seq });
    expect(got).toContain("Ledger invoice payroll close note 1");
    expect(got).toContain(`[Digest: ${digestId}]`);
    const asOf = await recallEntries(
      { query: "Ledger invoice payroll close note 1", topK: 20, synthesize: false },
      t.env, ctx, DEFAULTS, { asOf: before },
    );
    const hit = asOf.matches.find(m => m.id === "src1");
    expect(hit, `as-of matches: ${asOf.matches.map(m => m.id).join(",")}`).toBeTruthy();
    expect(hit!.content).toContain(`[Digest: ${digestId}]`);
  });

  it("does not re-attach sources when the forgotten memory is restored", async () => {
    await envReady();
    const digestId = await buildDigest(12);
    await forget("src0");
    expect(await tagsOf("src1")).not.toContain("rolled-up");
    const trashed = (await getTrashedEntry(t.env, undefined, "src0"))!;
    await restoreEntry(t.env, trashed, change(), DEFAULTS);
    expect(await tagsOf(digestId)).toContain(DIGEST_RETIRED_TAG);
    expect(await recallIds("Ledger invoice payroll")).not.toContain(digestId);
    expect(await tagsOf("src1")).not.toContain("rolled-up");
    expect(await contentOf("src1")).not.toContain(`[Digest: ${digestId}]`);
    expect(await tagsOf("src0")).not.toContain("rolled-up");
    expect(await contentOf("src0")).not.toContain(`[Digest: ${digestId}]`);
  });

  it("leaves the old digest retired after a replacement exists and the source is restored", async () => {
    await envReady();
    const digestId = await buildDigest(12);
    await forget("src0");
    t.sqlite.db.prepare(`UPDATE entries SET recall_count = 0`).run();
    t.sqlite.db.prepare(`UPDATE entries SET created_at = ? WHERE id = ?`).bind(OLD, digestId).run();
    const rebuilt = await compressTag(TAG, t.env, ctx, { workspaceIds: [ws()] });
    expect(rebuilt.synthesizedId).toBeTruthy();
    const trashed = (await getTrashedEntry(t.env, undefined, "src0"))!;
    await restoreEntry(t.env, trashed, change(), DEFAULTS);
    expect(await tagsOf(digestId)).toContain(DIGEST_RETIRED_TAG);
    expect(await recallIds(DIGEST_TEXT)).not.toContain(digestId);
    expect(await contentOf("src1")).toContain(`[Digest: ${rebuilt.synthesizedId}]`);
    const live = await t.all<any>(`SELECT id FROM entries WHERE tags LIKE '%"synthesized"%' AND tags NOT LIKE '%"digest-retired"%'`);
    expect(live.map(r => r.id)).toEqual([rebuilt.synthesizedId]);
  });

  it("rejects editing a retired digest and marking it Trusted", async () => {
    await envReady();
    const digestId = await buildDigest(12);
    await forget("src0");
    const edited = await worker.fetch(req("POST", "/update", { body: { id: digestId, content: "Rewritten ledger summary." } }), t.env, ctx);
    expect(edited.status).toBe(409);
    expect(await edited.json()).toMatchObject({ ok: false, error: expect.stringMatching(/replaced/) });
    expect(await mcp("update", { id: digestId, content: "Rewritten ledger summary." })).toMatch(/replaced/);
    const trusted = await worker.fetch(req("POST", "/status", { body: { id: digestId, status: "canonical" } }), t.env, ctx);
    expect(trusted.status).toBe(409);
    expect(await trusted.json()).toMatchObject({ ok: false, error: expect.stringMatching(/replaced/) });
    expect(await mcp("set_status", { id: digestId, status: "canonical" })).toMatch(/replaced/);
    expect(await tagsOf(digestId)).toContain(DIGEST_RETIRED_TAG);
    expect(await tagsOf(digestId)).not.toContain("status:canonical");
    expect(await contentOf(digestId)).toContain(DIGEST_TEXT);
  });

  it("does not let a retired digest hold the 24h compression cooldown", async () => {
    await envReady();
    const digestId = await buildDigest(12);
    await forget("src0");
    t.sqlite.db.prepare(`UPDATE entries SET recall_count = 0`).run();
    const rebuilt = await compressTag(TAG, t.env, ctx, { workspaceIds: [ws()] });
    expect(rebuilt.synthesizedId).toBeTruthy();
    expect(rebuilt.synthesizedId).not.toBe(digestId);
  });

  it("keeps digest-retired through tagsAfterWrite, capture stripping, and a backup round trip", async () => {
    expect(tagsAfterWrite(["synthesized", DIGEST_RETIRED_TAG, "stale:as-of"])).toContain(DIGEST_RETIRED_TAG);
    expect(parseTags(["synthesized", DIGEST_RETIRED_TAG, "ledger"])).toEqual({ ok: true, tags: ["synthesized", DIGEST_RETIRED_TAG, "ledger"] });
    await envReady();
    const captured = await captureEntry("A fresh ledger note about invoices.", ["ledger", DIGEST_RETIRED_TAG], "api", t.env, ctx, DEFAULTS, { workspaceId: ws(), actorId: t.roots.ownerUserId });
    expect(captured.status).toBe("stored");
    if (captured.status !== "stored") throw new Error("capture failed");
    expect(await tagsOf(captured.id)).not.toContain(DIGEST_RETIRED_TAG);

    const digestId = await buildDigest(12);
    await forget("src0");
    const live = await captureEntry("Ledger invoice payroll close note about quarterly books.", [TAG], "api", t.env, ctx, DEFAULTS, { workspaceId: ws(), actorId: t.roots.ownerUserId });
    expect(live.status).toBe("stored");
    if (live.status !== "stored") throw new Error("capture failed");
    const updated = await updateEntryContent(t.env, live.id, "Ledger invoice payroll close note about quarterly books, revised.", DEFAULTS, undefined, undefined, { workspaceId: ws(), actorId: t.roots.ownerUserId }, change(), ws());
    expect(updated.status).toBe("updated");
    expect(await tagsOf(digestId)).toContain(DIGEST_RETIRED_TAG);

    const exported = await (await worker.fetch(req("GET", "/export"), t.env, ctx)).json() as any;
    expect(exported.entries.find((r: any) => r.id === digestId).tags).toEqual(expect.arrayContaining([DIGEST_RETIRED_TAG]));
    t.close();
    await envReady();
    const imported = await worker.fetch(req("POST", "/import", { body: exported }), t.env, ctx);
    expect(imported.status).toBe(200);
    expect(await tagsOf(digestId)).toContain(DIGEST_RETIRED_TAG);
    expect(await recallIds(DIGEST_TEXT)).not.toContain(digestId);

    const trashedDigest = await forget(digestId);
    expect(trashedDigest.status).toBe("deleted");
    const trashRow = (await getTrashedEntry(t.env, undefined, digestId))!;
    await restoreEntry(t.env, trashRow, change(), DEFAULTS);
    expect(await tagsOf(digestId)).toContain(DIGEST_RETIRED_TAG);
  });

  it("rejects undo on a retired digest so draft cannot be dropped", async () => {
    await envReady();
    const digestId = await buildDigest(12);
    await forget("src0");
    const before = await tagsOf(digestId);
    const undone = await revertEntry(t.env, owner(), digestId, change(), DEFAULTS, undefined, ws());
    expect(undone).toMatchObject({ status: "retired", error: expect.stringMatching(/replaced/) });
    expect(await tagsOf(digestId)).toEqual(before);
    expect(await tagsOf(digestId)).toContain("status:draft");
    expect(await tagsOf(digestId)).toContain(DIGEST_RETIRED_TAG);
    const rest = await worker.fetch(req("POST", "/undo", { body: { id: digestId } }), t.env, ctx);
    expect(rest.status).toBe(409);
    expect(await rest.json()).toMatchObject({ ok: false, error: expect.stringMatching(/replaced/) });
    expect(await mcp("undo", { id: digestId })).toMatch(/replaced/);
  });

  it("returns a restored, un-Wronged or undone source as an ordinary memory", async () => {
    async function expectOrdinary(id: string, digestId: string) {
      expect(await tagsOf(id)).not.toContain("rolled-up");
      expect(await contentOf(id)).not.toContain(`[Digest: ${digestId}]`);
      expect(await recallIds(`Ledger invoice payroll close note ${id.replace("src", "")}`)).toContain(id);
    }

    await envReady();
    const digestId = await buildDigest(12);
    await forget("src0");
    const trashed = (await getTrashedEntry(t.env, undefined, "src0"))!;
    await restoreEntry(t.env, trashed, change(), DEFAULTS);
    await expectOrdinary("src0", digestId);
    const digestTags = await tagsOf(digestId);
    await forget("src0");
    expect(await tagsOf(digestId)).toEqual(digestTags);
    const trashedAgain = (await getTrashedEntry(t.env, undefined, "src0"))!;
    await restoreEntry(t.env, trashedAgain, change(), DEFAULTS);
    t.sqlite.db.prepare(`UPDATE entries SET recall_count = 0`).run();
    t.sqlite.db.prepare(`UPDATE entries SET created_at = ? WHERE tags LIKE '%"synthesized"%'`).bind(OLD).run();
    const rebuilt = await compressTag(TAG, t.env, ctx, { workspaceIds: [ws()] });
    expect(rebuilt.synthesizedId).toBeTruthy();
    expect(await contentOf("src0")).toContain(`[Digest: ${rebuilt.synthesizedId}]`);
    t.close();

    await envReady();
    const digest2 = await buildDigest(12);
    await wrong("src0");
    await leaveWrong("src0");
    await expectOrdinary("src0", digest2);
    t.close();

    await envReady();
    const digest3 = await buildDigest(12);
    await wrong("src0");
    const undone = await revertEntry(t.env, owner(), "src0", change(), DEFAULTS, undefined, ws());
    expect(undone.status).toBe("reverted");
    expect(await tagsOf("src0")).not.toContain("status:deprecated");
    await expectOrdinary("src0", digest3);
    t.close();

    await envReady();
    const digest4 = await buildDigest(12);
    const rolled = await contentOf("src1");
    const appended = await appendToEntry(
      t.env, "src1", rolled, "payroll appendix after the rollup", [TAG, "rolled-up"], "api",
      DEFAULTS, undefined, { workspaceId: ws(), actorId: t.roots.ownerUserId }, change(), undefined, ws(),
    );
    expect(appended.eventId).toBeTruthy();
    await forget("src1");
    await forget("src0");
    const trashed1 = (await getTrashedEntry(t.env, undefined, "src1"))!;
    await restoreEntry(t.env, trashed1, change(), DEFAULTS);
    await expectOrdinary("src1", digest4);
    expect(await contentOf("src1")).toContain("payroll appendix after the rollup");
    const shown = await worker.fetch(req("GET", "/entry?id=src1"), t.env, ctx);
    expect(shown.status).toBe(200);
    expect(await shown.json()).toMatchObject({ ok: true });
    const restoredUndo = await revertEntry(t.env, owner(), "src1", change(), DEFAULTS, undefined, ws());
    expect(["reverted", "no_change"]).toContain(restoredUndo.status);
    const again = await worker.fetch(req("GET", "/entry?id=src1"), t.env, ctx);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ ok: true });
  });

  it("undoes Wrong without also reverting an earlier append or Trusted mark", async () => {
    await envReady();
    await buildDigest(12);
    const rolled = await contentOf("src0");
    const appended = await appendToEntry(
      t.env, "src0", rolled, "kept after leaving Wrong", [TAG, "rolled-up"], "api",
      DEFAULTS, undefined, { workspaceId: ws(), actorId: t.roots.ownerUserId }, change(), undefined, ws(),
    );
    expect(appended.eventId).toBeTruthy();
    expect((await applyStatus("src0", "canonical", t.env, change(), DEFAULTS, ws())).status).toBe("ok");
    await wrong("src0");
    const undone = await revertEntry(t.env, owner(), "src0", change(), DEFAULTS, undefined, ws());
    expect(undone.status).toBe("reverted");
    expect(await tagsOf("src0")).not.toContain("status:deprecated");
    expect(await tagsOf("src0")).toContain("status:canonical");
    expect(await contentOf("src0")).toContain("kept after leaving Wrong");
  });

  it("returns forbidden before retired when the caller cannot undo", async () => {
    await envReady();
    const { member } = await createMember(t.env, { name: "Bob" });
    const bob: Identity = {
      userId: member.userId, role: "member", personalWorkspaceId: member.personalWorkspaceId,
      companyWorkspaceIds: [t.roots.companyWorkspaceId], defaultShare: "",
    };
    t.seed("retd", {
      content: "Company digest built on a retracted ledger note.",
      tags: JSON.stringify(["synthesized", TAG, DIGEST_RETIRED_TAG, "status:draft"]),
      source: "system",
      workspace_id: t.roots.companyWorkspaceId,
      actor_id: t.roots.ownerUserId,
    });
    t.version("retd", 1, {
      workspace_id: t.roots.companyWorkspaceId,
      content: "Company digest before the flag.",
      tags: JSON.stringify(["synthesized", TAG, "status:draft"]),
    });
    const denied = await revertEntry(t.env, bob, "retd", { actorId: member.userId, channel: "rest" }, DEFAULTS, undefined, t.roots.companyWorkspaceId);
    expect(denied.status).toBe("forbidden");
    const ownerUndo = await revertEntry(t.env, owner(), "retd", change(), DEFAULTS, undefined, t.roots.companyWorkspaceId);
    expect(ownerUndo.status).toBe("retired");
  });

  it("does not put rolled-up or a retired digest link back when a released source is undone", async () => {
    await envReady();
    const digestId = await buildDigest(12);
    await forget("src0");
    expect(await tagsOf("src1")).not.toContain("rolled-up");
    const before = await contentOf("src1");
    const undone = await revertEntry(t.env, owner(), "src1", change(), DEFAULTS, undefined, ws());
    expect(undone.status).toBe("no_change");
    expect(await contentOf("src1")).toBe(before);
    expect(await tagsOf("src1")).not.toContain("rolled-up");
    expect(await contentOf("src1")).not.toContain(`[Digest: ${digestId}]`);
  });

  it("undoes an append on a released source", async () => {
    await envReady();
    await buildDigest(12);
    const rolled = await contentOf("src1");
    const appended = await appendToEntry(
      t.env, "src1", rolled, "note after the rollup", [TAG, "rolled-up"], "api",
      DEFAULTS, undefined, { workspaceId: ws(), actorId: t.roots.ownerUserId }, change(), undefined, ws(),
    );
    expect(appended.eventId).toBeTruthy();
    await forget("src0");
    const undone = await worker.fetch(req("POST", "/undo", { body: { id: "src1" } }), t.env, ctx);
    expect(undone.status).toBe(200);
    expect(await undone.json()).toMatchObject({ ok: true });
    expect(await contentOf("src1")).not.toContain("note after the rollup");
    expect(await contentOf("src1")).not.toContain("[Digest:");
    expect(await tagsOf("src1")).not.toContain("rolled-up");
  });

  it("retires a digest flagged before digest-retired and releases its sources", async () => {
    await envReady();
    const pairs = [
      { digest: "flagged", source: "flagged-src", digestSource: "system", tags: ["synthesized", TAG, RETRACTED_SOURCE_TAG, "status:draft"] },
      { digest: "healthy", source: "healthy-src", digestSource: "system", tags: ["synthesized", TAG, "status:draft"] },
      { digest: "nonsystem", source: "nonsystem-src", digestSource: "api", tags: ["synthesized", TAG, RETRACTED_SOURCE_TAG, "status:draft"] },
      { digest: "retired", source: "retired-src", digestSource: "system", tags: ["synthesized", TAG, RETRACTED_SOURCE_TAG, DIGEST_RETIRED_TAG, "status:draft"] },
      { digest: "trusted", source: "trusted-src", digestSource: "system", tags: ["synthesized", TAG, RETRACTED_SOURCE_TAG, "status:canonical"] },
      { digest: "edited", source: "edited-src", digestSource: "system", tags: ["synthesized", TAG, RETRACTED_SOURCE_TAG, "user-edited", "status:draft"] },
    ] as const;
    for (const pair of pairs) {
      t.seed(pair.source, {
        content: `Ledger invoice payroll close note ${pair.source} about quarterly books.\n\n[Digest: ${pair.digest}]`,
        tags: JSON.stringify([TAG, "rolled-up"]),
        source: "api",
        created_at: OLD,
        updated_at: OLD,
      });
      t.seed(pair.digest, {
        content: `${DIGEST_TEXT} ${pair.digest}`,
        tags: JSON.stringify(pair.tags),
        source: pair.digestSource,
        created_at: OLD,
        updated_at: OLD,
      });
    }
    const before = Object.fromEntries(await Promise.all(pairs.map(async pair => [pair.digest, {
      tags: await tagsOf(pair.digest),
      sourceTags: await tagsOf(pair.source),
      sourceContent: await contentOf(pair.source),
    }])));

    await runNightlyCompression(t.env, ctx, ws());

    expect(await tagsOf("flagged")).toContain(DIGEST_RETIRED_TAG);
    expect(await tagsOf("flagged-src")).not.toContain("rolled-up");
    expect(await contentOf("flagged-src")).not.toContain("[Digest: flagged]");
    for (const pair of pairs.filter(pair => pair.digest !== "flagged")) {
      expect(await tagsOf(pair.digest)).toEqual(before[pair.digest].tags);
      expect(await tagsOf(pair.source)).toEqual(before[pair.digest].sourceTags);
      expect(await contentOf(pair.source)).toBe(before[pair.digest].sourceContent);
      expect(await tagsOf(pair.source)).toContain("rolled-up");
    }
  });

  it("imports digest-retired only onto a system digest", async () => {
    await envReady();
    const imported = await worker.fetch(req("POST", "/import", { body: { entries: [
      { id: "plain", content: "Ordinary ledger note about invoices.", tags: ["ledger", DIGEST_RETIRED_TAG], source: "api", created_at: OLD },
      { id: "digest", content: DIGEST_TEXT, tags: ["synthesized", TAG, DIGEST_RETIRED_TAG, "status:draft"], source: "system", created_at: OLD },
    ] } }), t.env, ctx);
    expect(imported.status).toBe(200);
    expect(await tagsOf("plain")).not.toContain(DIGEST_RETIRED_TAG);
    expect(await tagsOf("digest")).toContain(DIGEST_RETIRED_TAG);
    expect(await recallIds("Ordinary ledger note")).toContain("plain");
    expect(await recallIds(DIGEST_TEXT)).not.toContain("digest");
  });

  it.each(["nightly cleanup", "live cascade"])("keeps the tags of a trashed source when the %s retires its digest", async (path) => {
    await envReady();
    const digestId = await buildDigest(12);
    const own = [TAG, "work", "my-own-tag"];
    for (const id of ["src1", "src2"]) {
      await t.env.DB.prepare(`UPDATE entries SET tags = ? WHERE id = ?`).bind(JSON.stringify([...own, "rolled-up"]), id).run();
    }
    const setDigestTags = (tags: string[]) =>
      t.env.DB.prepare(`UPDATE entries SET tags = ? WHERE id = ?`).bind(JSON.stringify(tags), digestId).run();
    // A Trusted digest is not retired, so both sources reach Trash still marked as rolled up.
    await setDigestTags(["synthesized", TAG, "status:canonical"]);
    await forget("src1");
    await forget("src2");
    if (path === "nightly cleanup") {
      await setDigestTags(["synthesized", TAG, "status:draft", RETRACTED_SOURCE_TAG]);
      expect(await retireLegacyHiddenDigests(t.env, change(), DEFAULTS, ws())).toBe(1);
      const stored = await t.one<{ type: string; tags: string }>(
        `SELECT json_type(row_json, '$.tags') AS type, json_extract(row_json, '$.tags') AS tags FROM entries_trash WHERE id = 'src1'`,
      );
      // Restore parses this as a string. A JSON array here comes back as no tags at all. Node's
      // SQLite stores the string either way, so the smoke check covers this in workerd too.
      expect(stored).toEqual({ type: "text", tags: JSON.stringify(own) });
    } else {
      await setDigestTags(["synthesized", TAG]);
      await forget("src0");
    }
    expect(await tagsOf(digestId)).toContain(DIGEST_RETIRED_TAG);

    await restoreEntry(t.env, (await getTrashedEntry(t.env, undefined, "src1"))!, change(), DEFAULTS);
    expect(await tagsOf("src1")).toEqual(own);
    expect(await contentOf("src1")).not.toContain("[Digest:");
    const undone = await worker.fetch(req("POST", "/undo", { body: { id: "src2" } }), t.env, ctx);
    expect(undone.status).toBe(200);
    expect(await tagsOf("src2")).toEqual(own);
  });

  it("looks up a cleaned-up digest by id rather than scanning the workspace", async () => {
    await envReady();
    t.seed("flagged-src", {
      content: "Ledger invoice payroll close note flagged-src about quarterly books.\n\n[Digest: flagged]",
      tags: JSON.stringify([TAG, "rolled-up"]),
      created_at: OLD,
      updated_at: OLD,
    });
    t.seed("flagged", {
      content: DIGEST_TEXT,
      tags: JSON.stringify(["synthesized", TAG, RETRACTED_SOURCE_TAG, "status:draft"]),
      source: "system",
      created_at: OLD,
      updated_at: OLD,
    });
    const prepared: { sql: string; args: unknown[] }[] = [];
    const db = t.env.DB as D1Database & { prepare: D1Database["prepare"] };
    const prepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => {
      const stmt = prepare(sql);
      const bind = stmt.bind.bind(stmt);
      stmt.bind = (...args: unknown[]) => {
        prepared.push({ sql, args });
        return bind(...args);
      };
      return stmt;
    }) as D1Database["prepare"];
    await retireLegacyHiddenDigests(t.env, change(), DEFAULTS, ws());
    const lookups = prepared.filter(row => row.sql.includes("+d.workspace_id"));
    expect(lookups.length).toBeGreaterThanOrEqual(4);
    for (const row of lookups) {
      const plan = (await t.env.DB.prepare(`EXPLAIN QUERY PLAN ${row.sql}`).bind(...row.args).all()).results as { detail: string }[];
      const digestSteps = plan.map(item => item.detail).filter(detail => /\bSEARCH d\b/.test(detail));
      expect(digestSteps.length).toBeGreaterThan(0);
      expect(digestSteps.every(detail => /sqlite_autoindex_entries_1/.test(detail))).toBe(true);
      expect(digestSteps.join(" | ")).not.toMatch(/idx_entries_workspace/);
    }
  });

  it("uses indexed lookups on the live cascade and the release prune", async () => {
    await envReady();
    await buildDigest(12);
    const prepared: { sql: string; args: unknown[] }[] = [];
    const db = t.env.DB as D1Database & { prepare: D1Database["prepare"] };
    const prepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => {
      const stmt = prepare(sql);
      const bind = stmt.bind.bind(stmt);
      stmt.bind = (...args: unknown[]) => {
        prepared.push({ sql, args });
        return bind(...args);
      };
      return stmt;
    }) as D1Database["prepare"];
    await forget("src0");
    const lookups = prepared.filter(row => row.sql.includes("+d.workspace_id"));
    expect(lookups.length).toBeGreaterThanOrEqual(4);
    for (const row of lookups) {
      const plan = (await t.env.DB.prepare(`EXPLAIN QUERY PLAN ${row.sql}`).bind(...row.args).all()).results as { detail: string }[];
      const digestSteps = plan.map(item => item.detail).filter(detail => /\bSEARCH d\b/.test(detail));
      expect(digestSteps.some(detail => /sqlite_autoindex_entries_1/.test(detail)), digestSteps.join(" | ")).toBe(true);
      expect(digestSteps.join(" | ")).not.toMatch(/idx_entries_workspace/);
    }
    const built = prepared.filter(row => row.sql.includes("+x.workspace_id"));
    expect(built.length).toBeGreaterThan(0);
    const prune = prepared.find(row => row.sql.includes("digest-release") && row.sql.startsWith("DELETE FROM entry_versions"));
    expect(prune).toBeTruthy();
    const prunePlan = (await t.env.DB.prepare(`EXPLAIN QUERY PLAN ${prune!.sql}`).bind(...prune!.args).all()).results as { detail: string }[];
    expect(prunePlan.map(item => item.detail).join(" | ")).toMatch(/idx_entry_versions_release_nonce/);
  });

  it("keeps 20 versions when a digest release prunes a source", async () => {
    await envReady();
    await buildDigest(12);
    const start = ((await t.one<{ n: number }>(`SELECT COALESCE(MAX(seq), 0) AS n FROM entry_versions WHERE entry_id = 'src1'`))!.n) + 1;
    for (let seq = start; seq < start + 24; seq++) t.version("src1", seq, { content: `older ${seq}`, reason: "append" });
    await forget("src0");
    const kept = await t.one<{ n: number }>(`SELECT COUNT(*) AS n FROM entry_versions WHERE entry_id = 'src1'`);
    expect(kept!.n).toBe(20);
  });

  it("does not hide a user-edited digest or release its sources", async () => {
    await envReady();
    const digestId = await buildDigest(12);
    t.sqlite.db.prepare(`UPDATE entries SET tags = ? WHERE id = ?`).bind(JSON.stringify(["synthesized", TAG, "user-edited"]), digestId).run();
    await forget("src0");
    expect(await tagsOf(digestId)).toContain(RETRACTED_SOURCE_TAG);
    expect(await recallIds(DIGEST_TEXT)).toContain(digestId);
    expect(await tagsOf("src1")).toContain("rolled-up");
    expect(await contentOf("src1")).toContain(`[Digest: ${digestId}]`);
  });
});
