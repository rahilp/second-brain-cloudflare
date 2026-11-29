/**
 * Regression for the 90-day OAuth client expiry (4.0.4).
 *
 * Drives the real @cloudflare/workers-oauth-provider through the Worker's own
 * fetch (register → authorize with the brain password → code exchange →
 * refresh), over a KV double that honours `expirationTtl` / `expiration`
 * against the faked clock the way Cloudflare KV does. Before 4.0.4 the
 * provider ran on its defaults: clients lapsed after 90 days and grants'
 * refresh tokens after 30, so the refresh at day 91 failed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// vitest.setup.ts replaces the provider with a pass-through router for the rest
// of the suite, because it imports `cloudflare:workers`, which node can't load.
// This file needs the real one: stub just that import (the library only uses it
// for an `instanceof WorkerEntrypoint` check) and take the actual provider.
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
vi.unmock("@cloudflare/workers-oauth-provider");
import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import worker from "../../src/index";
import { apiHandler } from "../../src/mcp/handler";
import { defaultHandler } from "../../src/routes";
import { makeTestEnv } from "../helpers/make-env";
import {
  MAX_FAILED_RUNS,
  MAX_REWRITES_PER_RUN,
  OAUTH_NO_EXPIRY_ATTEMPTS_KEY,
  OAUTH_NO_EXPIRY_MIGRATION_KEY,
  RETRY_BACKOFF_MS,
  ensureOAuthNoExpiryMigration,
  migrateOAuthRecordsToNoExpiry,
  resetOAuthNoExpiryMigrationLatch,
} from "../../src/oauth/no-expiry-migration";
import type { Env } from "../../src/env";

const DAY_MS = 86_400_000;
const ORIGIN = "https://brain.example";
const REDIRECT = "https://client.example/callback";
const VERIFIER = "a".repeat(64);

/** KV double that expires keys on the (faked) clock and reports `expiration` in list(). */
function makeExpiringKV() {
  const store = new Map<string, { value: string; expiration?: number }>();
  const nowSec = () => Math.floor(Date.now() / 1000);
  const live = (k: string) => {
    const e = store.get(k);
    if (!e) return undefined;
    if (e.expiration !== undefined && e.expiration <= nowSec()) { store.delete(k); return undefined; }
    return e;
  };
  const kv = {
    async get(key: string, opts?: string | { type?: string }) {
      const e = live(key);
      if (!e) return null;
      const type = typeof opts === "string" ? opts : opts?.type;
      return type === "json" ? JSON.parse(e.value) : e.value;
    },
    async put(key: string, value: string, opts: { expirationTtl?: number; expiration?: number } = {}) {
      if (opts.expirationTtl !== undefined && opts.expirationTtl < 60) throw new Error("KV PUT failed: 400 Invalid expiration_ttl");
      const expiration = opts.expiration ?? (opts.expirationTtl !== undefined ? nowSec() + opts.expirationTtl : undefined);
      store.set(key, { value: String(value), expiration });
    },
    async delete(key: string) { store.delete(key); },
    async list(opts: { prefix?: string } = {}) {
      const keys = [...store.keys()].filter(k => (!opts.prefix || k.startsWith(opts.prefix)) && live(k))
        .sort()
        .map(name => ({ name, ...(store.get(name)!.expiration !== undefined ? { expiration: store.get(name)!.expiration } : {}) }));
      return { keys, list_complete: true, cacheStatus: null };
    },
  };
  return { kv: kv as unknown as KVNamespace, store };
}

async function pkceChallenge(verifier: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

type Fetcher = { fetch: (req: Request, env: any, ctx: any) => Promise<Response> };
const ctx = { waitUntil: (_p: Promise<unknown>) => {}, passThroughOnException() {} } as unknown as ExecutionContext;

/** Register a public client, authorize it with the brain password, exchange the code. */
async function connect(f: Fetcher, env: Env) {
  const reg = await f.fetch(new Request(`${ORIGIN}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: "Claude", token_endpoint_auth_method: "none" }),
  }), env, ctx);
  expect(reg.status).toBe(201);
  const { client_id } = await reg.json() as { client_id: string };

  const q = new URLSearchParams({
    response_type: "code", client_id, redirect_uri: REDIRECT, state: "s",
    code_challenge: await pkceChallenge(VERIFIER), code_challenge_method: "S256",
  });
  const form = new FormData();
  form.set("password", env.AUTH_TOKEN);
  const auth = await f.fetch(new Request(`${ORIGIN}/oauth/authorize?${q}`, { method: "POST", body: form }), env, ctx);
  expect(auth.status).toBe(302);
  const code = new URL(auth.headers.get("Location")!).searchParams.get("code")!;
  expect(code).toBeTruthy();

  const tok = await token(f, env, { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id, code_verifier: VERIFIER });
  expect(tok.status).toBe(200);
  const body = await tok.json() as { access_token: string; refresh_token: string };
  return { client_id, refresh_token: body.refresh_token };
}

function token(f: Fetcher, env: Env, params: Record<string, string>) {
  return f.fetch(new Request(`${ORIGIN}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  }), env, ctx);
}

/** The provider exactly as src/index.ts built it before 4.0.4: library defaults. */
const preFixProvider = new OAuthProvider({
  apiRoute: "/mcp", apiHandler, defaultHandler,
  authorizeEndpoint: "/oauth/authorize", tokenEndpoint: "/oauth/token", clientRegistrationEndpoint: "/oauth/register",
});

let env: Env;
let store: Map<string, { value: string; expiration?: number }>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-06T12:00:00Z"));
  const kv = makeExpiringKV();
  store = kv.store;
  env = makeTestEnv(undefined, { OAUTH_KV: kv.kv });
  resetOAuthNoExpiryMigrationLatch();
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("OAuth connections outlive the old 90-day client window", () => {
  it("a client registered on 4.0.4 still exists and refreshes 91 days later", async () => {
    const { client_id, refresh_token } = await connect(worker, env);
    expect(store.get(`client:${client_id}`)!.expiration).toBeUndefined();
    const grantKey = [...store.keys()].find(k => k.startsWith("grant:"))!;
    expect(store.get(grantKey)!.expiration).toBeUndefined();

    vi.setSystemTime(Date.now() + 91 * DAY_MS);

    expect(await env.OAUTH_KV.get(`client:${client_id}`)).not.toBeNull();
    const refreshed = await token(worker, env, { grant_type: "refresh_token", refresh_token, client_id });
    expect(refreshed.status).toBe(200);
    const body = await refreshed.json() as { access_token: string; refresh_token: string };
    expect(body.access_token).toBeTruthy();

    // And the rotated refresh token keeps working another 91 days on.
    vi.setSystemTime(Date.now() + 91 * DAY_MS);
    const again = await token(worker, env, { grant_type: "refresh_token", refresh_token: body.refresh_token, client_id });
    expect(again.status).toBe(200);
  });

  it("control: a pre-4.0.4 connection is gone after 91 days without the migration", async () => {
    const { client_id, refresh_token } = await connect(preFixProvider, env);
    vi.setSystemTime(Date.now() + 91 * DAY_MS);
    expect(await env.OAUTH_KV.get(`client:${client_id}`)).toBeNull();
    const refreshed = await token(preFixProvider, env, { grant_type: "refresh_token", refresh_token, client_id });
    expect(refreshed.status).toBeGreaterThanOrEqual(400);
  });

  it("a pre-4.0.4 connection survives 91 days once the migration has run", async () => {
    const { client_id, refresh_token } = await connect(preFixProvider, env);
    // Upgrade to 4.0.4 ten days later; the first request runs the migration.
    vi.setSystemTime(Date.now() + 10 * DAY_MS);
    await ensureOAuthNoExpiryMigration(env);
    expect(store.get(`client:${client_id}`)!.expiration).toBeUndefined();

    vi.setSystemTime(Date.now() + 81 * DAY_MS); // day 91 after registering
    const refreshed = await token(worker, env, { grant_type: "refresh_token", refresh_token, client_id });
    expect(refreshed.status).toBe(200);
  });

  it("the first request after deploy runs the migration", async () => {
    const { client_id } = await connect(preFixProvider, env);
    const pending: Promise<unknown>[] = [];
    const waitCtx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
    await worker.fetch(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`), env, waitCtx);
    await Promise.all(pending);
    expect(store.get(`client:${client_id}`)!.expiration).toBeUndefined();
    expect(store.has(OAUTH_NO_EXPIRY_MIGRATION_KEY)).toBe(true);
  });
});

describe("OAuth no-expiry migration", () => {
  it("is safe to run more than once and logs how many keys it updated", async () => {
    await connect(preFixProvider, env);
    await connect(preFixProvider, env);
    const log = vi.mocked(console.log);

    await ensureOAuthNoExpiryMigration(env);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("updated 2 client and 2 grant record(s)"));

    const first = await migrateOAuthRecordsToNoExpiry(env);
    expect(first).toMatchObject({ clients: 0, grants: 0, complete: true });

    // A fresh isolate sees the marker and does not scan again.
    resetOAuthNoExpiryMigrationLatch();
    log.mockClear();
    const listSpy = vi.spyOn(env.OAUTH_KV, "list");
    await ensureOAuthNoExpiryMigration(env);
    expect(listSpy).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("leaves already-expired grants, auth-code grants, tokens and the Worker's own keys alone", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const put = (k: string, v: object, expiration?: number) => store.set(k, { value: JSON.stringify(v), expiration });
    put("grant:owner:expired", { id: "expired", expiresAt: nowSec - 5 }, nowSec + 30);
    put("grant:owner:pending-code", { id: "pending-code", authCodeId: "x" }, nowSec + 600);
    put("token:owner:g:t", { id: "t" }, nowSec + 3600);
    put("config:overrides", { a: 1 }, nowSec + 3600);

    const r = await migrateOAuthRecordsToNoExpiry(env);
    expect(r).toMatchObject({ clients: 0, grants: 0, expiredGrantsSkipped: 1, complete: true });
    for (const k of ["grant:owner:expired", "grant:owner:pending-code", "token:owner:g:t", "config:overrides"]) {
      expect(store.get(k)!.expiration).toBeDefined();
    }
  });

  it("stops at the per-run cap without setting the marker, and finishes on the next run", async () => {
    const exp = Math.floor(Date.now() / 1000) + 30 * 86_400;
    for (let i = 0; i < MAX_REWRITES_PER_RUN + 5; i++) store.set(`client:c${String(i).padStart(4, "0")}`, { value: "{}", expiration: exp });

    await ensureOAuthNoExpiryMigration(env);
    expect(store.has(OAUTH_NO_EXPIRY_MIGRATION_KEY)).toBe(false);
    await ensureOAuthNoExpiryMigration(env);
    expect(store.has(OAUTH_NO_EXPIRY_MIGRATION_KEY)).toBe(true);
    expect([...store.entries()].filter(([k, e]) => k.startsWith("client:") && e.expiration !== undefined)).toHaveLength(0);
  });

  it("never writes back a grant a token refresh rotated mid-rewrite", async () => {
    const { client_id, refresh_token } = await connect(preFixProvider, env);
    const grantKey = [...store.keys()].find(k => k.startsWith("grant:"))!;

    // A real refresh lands between the migration's first read of the grant and
    // its write: the window the re-read guards.
    let rotated: string | undefined;
    const realGet = env.OAUTH_KV.get.bind(env.OAUTH_KV);
    let grantReads = 0;
    (env.OAUTH_KV as any).get = async (key: string, opts?: any) => {
      const v = await realGet(key, opts);
      if (key === grantKey && ++grantReads === 1) {
        const res = await token(preFixProvider, env, { grant_type: "refresh_token", refresh_token, client_id });
        expect(res.status).toBe(200);
        rotated = ((await res.json()) as { refresh_token: string }).refresh_token;
      }
      return v;
    };

    const r = await migrateOAuthRecordsToNoExpiry(env);
    expect(r).toMatchObject({ clients: 1, grants: 0, changedDuringRewrite: 1, leftoverKeys: [grantKey] });
    (env.OAUTH_KV as any).get = realGet;

    // The rotated refresh token still works: the stale copy was not written back.
    const again = await token(worker, env, { grant_type: "refresh_token", refresh_token: rotated!, client_id });
    expect(again.status).toBe(200);
    const next = ((await again.json()) as { refresh_token: string }).refresh_token;

    // And a later run migrates the grant (the background run that worker.fetch
    // starts may already have), which then outlives the old 30-day window.
    await ensureOAuthNoExpiryMigration(env);
    const migrated = store.get(grantKey)!;
    expect(migrated.expiration).toBeUndefined();
    expect(JSON.parse(migrated.value).expiresAt).toBeUndefined();
    vi.setSystemTime(Date.now() + 91 * DAY_MS);
    expect((await token(worker, env, { grant_type: "refresh_token", refresh_token: next, client_id })).status).toBe(200);
  });

  it("a record that keeps failing backs off, then sets the marker after MAX_FAILED_RUNS and logs what was left", async () => {
    await connect(preFixProvider, env);
    const grantKey = [...store.keys()].find(k => k.startsWith("grant:"))!;
    const realPut = env.OAUTH_KV.put.bind(env.OAUTH_KV);
    (env.OAUTH_KV as any).put = async (key: string, value: string, opts?: any) => {
      if (key.startsWith("grant:")) throw new Error("KV PUT failed: 429 daily write limit");
      return realPut(key, value, opts);
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const listSpy = vi.spyOn(env.OAUTH_KV, "list");

    for (let run = 1; run < MAX_FAILED_RUNS; run++) {
      await ensureOAuthNoExpiryMigration(env);
      expect(store.has(OAUTH_NO_EXPIRY_MIGRATION_KEY)).toBe(false);
      expect(await env.OAUTH_KV.get(OAUTH_NO_EXPIRY_ATTEMPTS_KEY)).toBe(String(run));
      // Within the backoff window this isolate does not rescan.
      const scans = listSpy.mock.calls.length;
      await ensureOAuthNoExpiryMigration(env);
      expect(listSpy.mock.calls.length).toBe(scans);
      vi.setSystemTime(Date.now() + RETRY_BACKOFF_MS + 1);
    }

    await ensureOAuthNoExpiryMigration(env);
    const marker = JSON.parse((await env.OAUTH_KV.get(OAUTH_NO_EXPIRY_MIGRATION_KEY))!);
    expect(marker).toMatchObject({ gaveUp: true, attempts: MAX_FAILED_RUNS, leftoverKeys: [grantKey] });
    expect(errors).toHaveBeenCalledWith(expect.stringContaining(grantKey));

    // Done for good: no further scans.
    const scans = listSpy.mock.calls.length;
    vi.setSystemTime(Date.now() + RETRY_BACKOFF_MS + 1);
    await ensureOAuthNoExpiryMigration(env);
    expect(listSpy.mock.calls.length).toBe(scans);
  });
});
