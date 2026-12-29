/**
 * A mapped Notion page or calendar event whose memory was deleted in Second Brain
 * must not be recreated when the source later changes. Restore from Trash is the
 * way back, and a skipped edit made while the row was gone is applied then.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { makeTestEnv, makeMemoryKV } from "../helpers/make-env";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { makeMirrorStore } from "../../src/integrations/mirror";
import { notionProvider, makeCalendarProvider, loadIntegration, SYNC_PAGE_BATCH } from "../../src/integrations";
import { SYNC_EVENT_BATCH } from "../../src/integrations/calendar";
import { forgetEntry } from "../../src/capture/lifecycle";
import { deleteForever, getTrashedEntry, purgeTrash, restoreEntry } from "../../src/memory/trash";
import { resolveConfig } from "../../src/config";
import type { Env } from "../../src/env";
import type { IntegrationRecord } from "../../src/integrations";

const DAY_MS = 86_400_000;
const change = { actorId: "u", channel: "rest" as const };

let sqlite: SqliteD1;
afterEach(() => { sqlite?.close(); vi.unstubAllGlobals(); });

function notionPage(id: string, title: string, lastEdited: string, archived = false) {
  return {
    object: "page", id, last_edited_time: lastEdited, archived, in_trash: false,
    url: `https://notion.so/${id}`,
    properties: { title: { type: "title", title: [{ plain_text: title }] } },
  };
}
function paragraph(text: string) {
  return { object: "block", id: `blk-${text}`, type: "paragraph", has_children: false, paragraph: { rich_text: [{ plain_text: text }] } };
}

function stubNotion(fixture: { pages: any[]; blocks: Record<string, any[]> }) {
  vi.stubGlobal("fetch", vi.fn(async (input: any) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.endsWith("/search")) {
      return new Response(JSON.stringify({ results: fixture.pages, has_more: false, next_cursor: null }), { status: 200 });
    }
    const m = url.match(/\/blocks\/([^/?]+)\/children/);
    if (m) return new Response(JSON.stringify({ results: fixture.blocks[m[1]] ?? [], has_more: false }), { status: 200 });
    return new Response("not found", { status: 404 });
  }));
}

function toIcsUtc(ms: number) {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}
function calendarIcs(events: { uid: string; summary: string; stamp: number; start: number }[]) {
  const body = events.flatMap((e) => [
    "BEGIN:VEVENT", `UID:${e.uid}`, `DTSTAMP:${toIcsUtc(e.stamp)}`,
    `DTSTART:${toIcsUtc(e.start)}`, `DTEND:${toIcsUtc(e.start + 3600_000)}`,
    `SUMMARY:${e.summary}`, "END:VEVENT",
  ]);
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", ...body, "END:VCALENDAR"].join("\r\n");
}
function stubCalendar(ics: string) {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, text: async () => ics })));
}

function seed(provider: string, token: string): IntegrationRecord {
  return {
    provider, authKind: "token", credentials: { token },
    config: { mirrorWorkspace: "personal" }, status: "connected", workspaceName: "ws",
    lastSyncedAt: null, lastSyncError: null, itemMap: {}, createdAt: 1, updatedAt: 1,
  };
}

async function setup() {
  resetDatabaseInit();
  sqlite = makeSqliteD1();
  const kv = makeMemoryKV();
  const env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: kv }) as Env;
  await initializeDatabase(env);
  const roots = await ensureTenantBootstrap(env);
  const writeCtx = { workspaceId: roots.ownerPersonalWorkspaceId, actorId: roots.ownerUserId };
  return { env, kv, roots, writeCtx };
}

async function liveRows(env: Env, source: string) {
  return (await env.DB.prepare(`SELECT id, content, tags FROM entries WHERE source = ?`).bind(source).all() as { results: { id: string; content: string; tags: string }[] }).results ?? [];
}

async function forget(env: Env, id: string, workspaceId: string) {
  const r = await forgetEntry(id, env, change, { reason: "forget", config: await resolveConfig(env), purge: false }, workspaceId);
  expect(r.status).toBe("deleted");
}

const calendarProvider = () => makeCalendarProvider({
  id: "calendar-google", name: "Google Calendar", connectLabel: "", connectPlaceholder: "", connectHint: "",
});

describe("Notion: deleted memories stay deleted across later source edits", () => {
  it("forget, edit, sync does not recreate; the following sync is idle", async () => {
    const { env, kv, roots, writeCtx } = await setup();
    await kv.put("integrations:notion", JSON.stringify(seed("notion", "secret")));
    const fixture = { pages: [notionPage("p1", "Note", "2026-01-01T00:00:00.000Z")], blocks: { p1: [paragraph("v1")] } };
    stubNotion(fixture);
    const store = makeMirrorStore(env, writeCtx, undefined, "notion");
    expect(await notionProvider.sync({ OAUTH_KV: kv }, store)).toMatchObject({ ok: true, created: 1 });
    const original = (await liveRows(env, "notion"))[0];

    await forget(env, original.id, roots.ownerPersonalWorkspaceId);
    fixture.pages = [notionPage("p1", "Note", "2026-01-02T00:00:00.000Z")];
    fixture.blocks.p1 = [paragraph("v2")];

    const skipped = await notionProvider.sync({ OAUTH_KV: kv }, store);
    expect(skipped).toMatchObject({ ok: true, created: 0, updated: 0, skipped: 1 });
    expect(await liveRows(env, "notion")).toHaveLength(0);
    expect((await loadIntegration({ OAUTH_KV: kv }, "notion"))!.itemMap.p1).toMatchObject({ entryId: original.id, skipped: true });

    const idle = await notionProvider.sync({ OAUTH_KV: kv }, store);
    expect(idle).toMatchObject({ ok: true, created: 0, updated: 0, skipped: 0, remaining: 0 });
    expect(await liveRows(env, "notion")).toHaveLength(0);
  });

  it("the same hold after Delete forever and after trash purge", async () => {
    const { env, kv, roots, writeCtx } = await setup();
    await kv.put("integrations:notion", JSON.stringify(seed("notion", "secret")));
    const fixture = {
      pages: [notionPage("forever", "A", "2026-01-01T00:00:00.000Z"), notionPage("purged", "B", "2026-01-01T00:00:00.000Z")],
      blocks: { forever: [paragraph("a1")], purged: [paragraph("b1")] },
    };
    stubNotion(fixture);
    const store = makeMirrorStore(env, writeCtx, undefined, "notion");
    expect(await notionProvider.sync({ OAUTH_KV: kv }, store)).toMatchObject({ created: 2 });
    const rows = await liveRows(env, "notion");
    const forever = rows.find((r) => r.content.includes("a1"))!;
    const purged = rows.find((r) => r.content.includes("b1"))!;

    await forget(env, forever.id, roots.ownerPersonalWorkspaceId);
    const trash = await getTrashedEntry(env, undefined, forever.id);
    expect((await deleteForever(env, forever.id, change, roots.ownerPersonalWorkspaceId, trash!.nonce)).status).toBe("deleted");

    await forget(env, purged.id, roots.ownerPersonalWorkspaceId);
    await env.DB.prepare(`UPDATE entries_trash SET deleted_at = 1 WHERE id = ?`).bind(purged.id).run();
    expect((await purgeTrash(env, await resolveConfig(env), { ceiling: 10, rowTarget: 5000, now: Date.now() })).purged).toBeGreaterThan(0);

    fixture.pages = [notionPage("forever", "A", "2026-01-03T00:00:00.000Z"), notionPage("purged", "B", "2026-01-03T00:00:00.000Z")];
    fixture.blocks.forever = [paragraph("a2")];
    fixture.blocks.purged = [paragraph("b2")];
    expect(await notionProvider.sync({ OAUTH_KV: kv }, store)).toMatchObject({ created: 0, skipped: 2 });
    expect(await liveRows(env, "notion")).toHaveLength(0);
    expect(await notionProvider.sync({ OAUTH_KV: kv }, store)).toMatchObject({ created: 0, skipped: 0, remaining: 0 });
  });

  it("forget, edit, sync, restore updates the same id and leaves one copy", async () => {
    const { env, kv, roots, writeCtx } = await setup();
    await kv.put("integrations:notion", JSON.stringify(seed("notion", "secret")));
    const fixture = { pages: [notionPage("p1", "Note", "2026-01-01T00:00:00.000Z")], blocks: { p1: [paragraph("v1")] } };
    stubNotion(fixture);
    const store = makeMirrorStore(env, writeCtx, undefined, "notion");
    await notionProvider.sync({ OAUTH_KV: kv }, store);
    const original = (await liveRows(env, "notion"))[0];

    await forget(env, original.id, roots.ownerPersonalWorkspaceId);
    fixture.pages = [notionPage("p1", "Note", "2026-01-02T00:00:00.000Z")];
    fixture.blocks.p1 = [paragraph("v2")];
    expect(await notionProvider.sync({ OAUTH_KV: kv }, store)).toMatchObject({ skipped: 1, created: 0 });

    const trashed = await getTrashedEntry(env, undefined, original.id);
    expect((await restoreEntry(env, trashed!, change, await resolveConfig(env))).status).toBe("restored");

    const caughtUp = await notionProvider.sync({ OAUTH_KV: kv }, store);
    expect(caughtUp).toMatchObject({ ok: true, created: 0, updated: 1 });
    const live = await liveRows(env, "notion");
    expect(live).toHaveLength(1);
    expect(live[0].id).toBe(original.id);
    expect(live[0].content).toContain("v2");
    expect((await loadIntegration({ OAUTH_KV: kv }, "notion"))!.itemMap.p1.skipped).toBeUndefined();
  });

  it("more skipped pages than one batch still lets a later new page import", async () => {
    const { env, kv, roots, writeCtx } = await setup();
    await kv.put("integrations:notion", JSON.stringify(seed("notion", "secret")));
    const n = SYNC_PAGE_BATCH + 1;
    const fixture = {
      pages: Array.from({ length: n }, (_, i) => notionPage(`p${i}`, `N${i}`, `2026-01-0${i + 1}T00:00:00.000Z`)),
      blocks: Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i}`, [paragraph(`old ${i}`)]])),
    };
    stubNotion(fixture);
    const store = makeMirrorStore(env, writeCtx, undefined, "notion");
    while ((await notionProvider.sync({ OAUTH_KV: kv }, store) as { remaining: number }).remaining > 0) { /* drain initial import */ }
    for (const row of await liveRows(env, "notion")) await forget(env, row.id, roots.ownerPersonalWorkspaceId);

    fixture.pages = [
      ...Array.from({ length: n }, (_, i) => notionPage(`p${i}`, `N${i}`, `2026-02-0${i + 1}T00:00:00.000Z`)),
      notionPage("fresh", "New", "2026-03-01T00:00:00.000Z"),
    ];
    for (let i = 0; i < n; i++) fixture.blocks[`p${i}`] = [paragraph(`new ${i}`)];
    fixture.blocks.fresh = [paragraph("brand new")];

    const first = await notionProvider.sync({ OAUTH_KV: kv }, store);
    expect(first).toMatchObject({ created: 0, skipped: SYNC_PAGE_BATCH, remaining: 2 });
    const second = await notionProvider.sync({ OAUTH_KV: kv }, store);
    expect(second).toMatchObject({ created: 1, skipped: 1, remaining: 0 });
    const live = await liveRows(env, "notion");
    expect(live).toHaveLength(1);
    expect(live[0].content).toContain("brand new");
  });

  it("a Wrong mirror still updates in place and stays Wrong", async () => {
    const { env, kv, writeCtx } = await setup();
    await kv.put("integrations:notion", JSON.stringify(seed("notion", "secret")));
    const fixture = { pages: [notionPage("p1", "Note", "2026-01-01T00:00:00.000Z")], blocks: { p1: [paragraph("v1")] } };
    stubNotion(fixture);
    const store = makeMirrorStore(env, writeCtx, undefined, "notion");
    await notionProvider.sync({ OAUTH_KV: kv }, store);
    const original = (await liveRows(env, "notion"))[0];
    await env.DB.prepare(`UPDATE entries SET tags = ? WHERE id = ?`).bind(JSON.stringify(["notion", "status:deprecated"]), original.id).run();

    fixture.pages = [notionPage("p1", "Note", "2026-01-02T00:00:00.000Z")];
    fixture.blocks.p1 = [paragraph("v2")];
    expect(await notionProvider.sync({ OAUTH_KV: kv }, store)).toMatchObject({ created: 0, updated: 1 });
    const live = await liveRows(env, "notion");
    expect(live).toHaveLength(1);
    expect(live[0].id).toBe(original.id);
    expect(live[0].content).toContain("v2");
    expect(JSON.parse(live[0].tags)).toContain("status:deprecated");
  });

  it("unsharing a live mirror still deletes it, and sharing it again imports a new memory", async () => {
    const { env, kv, writeCtx } = await setup();
    await kv.put("integrations:notion", JSON.stringify(seed("notion", "secret")));
    const fixture = { pages: [notionPage("p1", "Note", "2026-01-01T00:00:00.000Z")], blocks: { p1: [paragraph("v1")] } };
    stubNotion(fixture);
    const store = makeMirrorStore(env, writeCtx, undefined, "notion");
    await notionProvider.sync({ OAUTH_KV: kv }, store);
    const original = (await liveRows(env, "notion"))[0];

    fixture.pages = [];
    expect(await notionProvider.sync({ OAUTH_KV: kv }, store)).toMatchObject({ deleted: 1 });
    expect(await liveRows(env, "notion")).toHaveLength(0);
    expect((await loadIntegration({ OAUTH_KV: kv }, "notion"))!.itemMap).toEqual({});

    fixture.pages = [notionPage("p1", "Note", "2026-01-04T00:00:00.000Z")];
    fixture.blocks.p1 = [paragraph("back")];
    expect(await notionProvider.sync({ OAUTH_KV: kv }, store)).toMatchObject({ created: 1 });
    const live = await liveRows(env, "notion");
    expect(live).toHaveLength(1);
    expect(live[0].id).not.toBe(original.id);
  });

  it("a skipped key named constructor is handled safely", async () => {
    const { env, kv, roots, writeCtx } = await setup();
    await kv.put("integrations:notion", JSON.stringify(seed("notion", "secret")));
    const fixture = { pages: [notionPage("constructor", "Odd", "2026-01-01T00:00:00.000Z")], blocks: { constructor: [paragraph("v1")] } };
    stubNotion(fixture);
    const store = makeMirrorStore(env, writeCtx, undefined, "notion");
    await notionProvider.sync({ OAUTH_KV: kv }, store);
    const original = (await liveRows(env, "notion"))[0];
    await forget(env, original.id, roots.ownerPersonalWorkspaceId);

    fixture.pages = [notionPage("constructor", "Odd", "2026-01-02T00:00:00.000Z")];
    fixture.blocks.constructor = [paragraph("v2")];
    expect(await notionProvider.sync({ OAUTH_KV: kv }, store)).toMatchObject({ created: 0, skipped: 1 });
    expect(await liveRows(env, "notion")).toHaveLength(0);
    const map = (await loadIntegration({ OAUTH_KV: kv }, "notion"))!.itemMap;
    expect(Object.hasOwn(map, "constructor")).toBe(true);
    expect(map.constructor).toMatchObject({ entryId: original.id, skipped: true });
  });
});

describe("calendar: deleted memories stay deleted across later source edits", () => {
  const start = Date.now() + 3 * DAY_MS;

  it("forget, edit, sync does not recreate; the following sync is idle", async () => {
    const { env, kv, roots, writeCtx } = await setup();
    await kv.put("integrations:calendar-google", JSON.stringify(seed("calendar-google", "https://cal.example/x.ics")));
    stubCalendar(calendarIcs([{ uid: "e1@test", summary: "Standup", stamp: Date.now(), start }]));
    const store = makeMirrorStore(env, writeCtx, undefined, "calendar-google");
    const provider = calendarProvider();
    expect(await provider.sync({ OAUTH_KV: kv }, store)).toMatchObject({ created: 1 });
    const original = (await liveRows(env, "calendar-google"))[0];

    await forget(env, original.id, roots.ownerPersonalWorkspaceId);
    stubCalendar(calendarIcs([{ uid: "e1@test", summary: "Standup moved", stamp: Date.now() + 1000, start }]));
    expect(await provider.sync({ OAUTH_KV: kv }, store)).toMatchObject({ created: 0, skipped: 1 });
    expect(await liveRows(env, "calendar-google")).toHaveLength(0);
    expect(await provider.sync({ OAUTH_KV: kv }, store)).toMatchObject({ created: 0, skipped: 0, remaining: 0 });
  });

  it("the same hold after Delete forever", async () => {
    const { env, kv, roots, writeCtx } = await setup();
    await kv.put("integrations:calendar-google", JSON.stringify(seed("calendar-google", "https://cal.example/x.ics")));
    stubCalendar(calendarIcs([{ uid: "e1@test", summary: "Standup", stamp: Date.now(), start }]));
    const store = makeMirrorStore(env, writeCtx, undefined, "calendar-google");
    const provider = calendarProvider();
    await provider.sync({ OAUTH_KV: kv }, store);
    const original = (await liveRows(env, "calendar-google"))[0];
    await forget(env, original.id, roots.ownerPersonalWorkspaceId);
    const trash = await getTrashedEntry(env, undefined, original.id);
    expect((await deleteForever(env, original.id, change, roots.ownerPersonalWorkspaceId, trash!.nonce)).status).toBe("deleted");

    stubCalendar(calendarIcs([{ uid: "e1@test", summary: "Standup moved", stamp: Date.now() + 1000, start }]));
    expect(await provider.sync({ OAUTH_KV: kv }, store)).toMatchObject({ created: 0, skipped: 1 });
    expect(await liveRows(env, "calendar-google")).toHaveLength(0);
  });

  it("forget, edit, sync, restore updates the same id and leaves one copy", async () => {
    const { env, kv, roots, writeCtx } = await setup();
    await kv.put("integrations:calendar-google", JSON.stringify(seed("calendar-google", "https://cal.example/x.ics")));
    stubCalendar(calendarIcs([{ uid: "e1@test", summary: "Standup", stamp: Date.now(), start }]));
    const store = makeMirrorStore(env, writeCtx, undefined, "calendar-google");
    const provider = calendarProvider();
    await provider.sync({ OAUTH_KV: kv }, store);
    const original = (await liveRows(env, "calendar-google"))[0];

    await forget(env, original.id, roots.ownerPersonalWorkspaceId);
    stubCalendar(calendarIcs([{ uid: "e1@test", summary: "Standup moved", stamp: Date.now() + 1000, start }]));
    expect(await provider.sync({ OAUTH_KV: kv }, store)).toMatchObject({ skipped: 1 });

    const trashed = await getTrashedEntry(env, undefined, original.id);
    expect((await restoreEntry(env, trashed!, change, await resolveConfig(env))).status).toBe("restored");
    expect(await provider.sync({ OAUTH_KV: kv }, store)).toMatchObject({ created: 0, updated: 1 });
    const live = await liveRows(env, "calendar-google");
    expect(live).toHaveLength(1);
    expect(live[0].id).toBe(original.id);
    expect(live[0].content).toContain("Standup moved");
  });

  it("more skipped events than one batch still lets a later new event import", async () => {
    const { env, kv, roots, writeCtx } = await setup();
    await kv.put("integrations:calendar-google", JSON.stringify(seed("calendar-google", "https://cal.example/x.ics")));
    const n = SYNC_EVENT_BATCH + 1;
    const events = Array.from({ length: n }, (_, i) => ({
      uid: `e${i}@test`, summary: `Old ${i}`, stamp: Date.now(), start: start + i * 3600_000,
    }));
    stubCalendar(calendarIcs(events));
    const store = makeMirrorStore(env, writeCtx, undefined, "calendar-google");
    const provider = calendarProvider();
    while ((await provider.sync({ OAUTH_KV: kv }, store) as { remaining: number }).remaining > 0) { /* drain */ }
    for (const row of await liveRows(env, "calendar-google")) await forget(env, row.id, roots.ownerPersonalWorkspaceId);

    stubCalendar(calendarIcs([
      ...events.map((e, i) => ({ ...e, summary: `New ${i}`, stamp: Date.now() + 5000 })),
      { uid: "fresh@test", summary: "Brand new", stamp: Date.now() + 5000, start: start + n * 3600_000 },
    ]));
    const first = await provider.sync({ OAUTH_KV: kv }, store);
    expect(first).toMatchObject({ created: 0, skipped: SYNC_EVENT_BATCH, remaining: 2 });
    const second = await provider.sync({ OAUTH_KV: kv }, store);
    expect(second).toMatchObject({ created: 1, skipped: 1, remaining: 0 });
    const live = await liveRows(env, "calendar-google");
    expect(live).toHaveLength(1);
    expect(live[0].content).toContain("Brand new");
  });

  it("removing a live event still deletes the mirror, and putting it back imports again", async () => {
    const { env, kv, writeCtx } = await setup();
    await kv.put("integrations:calendar-google", JSON.stringify(seed("calendar-google", "https://cal.example/x.ics")));
    stubCalendar(calendarIcs([{ uid: "e1@test", summary: "Standup", stamp: Date.now(), start }]));
    const store = makeMirrorStore(env, writeCtx, undefined, "calendar-google");
    const provider = calendarProvider();
    await provider.sync({ OAUTH_KV: kv }, store);
    const original = (await liveRows(env, "calendar-google"))[0];

    stubCalendar(calendarIcs([]));
    expect(await provider.sync({ OAUTH_KV: kv }, store)).toMatchObject({ deleted: 1 });
    expect((await loadIntegration({ OAUTH_KV: kv }, "calendar-google"))!.itemMap).toEqual({});

    stubCalendar(calendarIcs([{ uid: "e1@test", summary: "Standup", stamp: Date.now() + 1000, start }]));
    expect(await provider.sync({ OAUTH_KV: kv }, store)).toMatchObject({ created: 1 });
    const live = await liveRows(env, "calendar-google");
    expect(live).toHaveLength(1);
    expect(live[0].id).not.toBe(original.id);
  });
});
