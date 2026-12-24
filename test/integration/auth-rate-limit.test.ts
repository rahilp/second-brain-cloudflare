/** Limits on failed sign-ins and OAuth client registrations, through the real fetch entry. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import type { Env } from "../../src/env";
import { resetDatabaseInit } from "../../src/db/init";
import { clientAddress, MAX_REGISTRATIONS_PER_DAY, resetAuthRateLimit } from "../../src/lib/auth-rate-limit";
import { resetVerifiedTokens } from "../../src/lib/identity";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";

const TOKEN = "test-token";
const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
let sqlite: SqliteD1;
let env: Env;
let counts: Map<string, number>;

function call(path: string, { method = "GET", ip = "192.0.2.1", token, host = "brain.test", body = JSON.stringify({ redirect_uris: [] }) }: { method?: string; ip?: string; token?: string; host?: string; body?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (ip) headers["CF-Connecting-IP"] = ip;
  if (token) headers.Authorization = `Bearer ${token}`;
  return worker.fetch(new Request(`https://${host}${path}`, {
    method, headers, ...(method === "POST" ? { body } : {}),
  }), env, ctx);
}

beforeEach(() => {
  resetDatabaseInit();
  resetAuthRateLimit();
  resetVerifiedTokens();
  sqlite = makeSqliteD1();
  counts = new Map();
  env = makeTestEnv(undefined, {
    DB: sqlite.db as unknown as D1Database, OAUTH_KV: makeMemoryKV(), AUTH_TOKEN: TOKEN,
    AUTH_RATE_LIMITER: {
      limit: async ({ key }: { key: string }) => {
        const n = counts.get(key) ?? 0;
        if (n >= 3) return { success: false };
        counts.set(key, n + 1);
        return { success: true };
      },
    } as RateLimit,
  });
});
afterEach(() => { vi.useRealTimers(); sqlite.close(); });

describe("failed sign-ins", () => {
  it("pauses an address that keeps failing, and no other", async () => {
    for (let i = 0; i < 4; i++) expect((await call("/count", { token: "wrong" })).status).toBe(401);
    const res = await call("/count", { token: "wrong" });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await res.json()).toMatchObject({ error: "rate_limited" });
    expect((await call("/count", { token: TOKEN, ip: "192.0.2.2" })).status).toBe(200);
  });

  it("lifts the pause after a minute", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    for (let i = 0; i < 4; i++) await call("/count", { token: "wrong" });
    expect((await call("/count", { token: TOKEN })).status).toBe(429);
    vi.setSystemTime(Date.now() + 61_000);
    expect((await call("/count", { token: TOKEN })).status).toBe(200);
  });

  it("does not count successes or requests that carried no credential", async () => {
    for (let i = 0; i < 6; i++) {
      expect((await call("/count", { token: TOKEN })).status).toBe(200);
      expect((await call("/mcp", { method: "POST" })).status).toBe(401);
    }
    expect(counts.size).toBe(0);
  });

  it("does not pause a verified token or an OAuth connection behind the same address", async () => {
    expect((await call("/count", { token: TOKEN })).status).toBe(200);
    for (let i = 0; i < 5; i++) await call("/count", { token: "wrong" });
    expect((await call("/count", { token: "wrong" })).status).toBe(429);
    expect((await call("/count", { token: TOKEN })).status).toBe(200);
    expect((await call("/mcp", { method: "POST", token: "usr-1:grant:secret" })).status).not.toBe(429);
    expect((await call("/oauth/token", { method: "POST" })).status).not.toBe(429);
  });

  it("does not count protocol errors or refused OAuth access tokens", async () => {
    for (let i = 0; i < 6; i++) {
      await call("/oauth/authorize");
      await call("/oauth/token", { method: "POST" });
      expect((await call("/count", { token: "usr-1:grant:secret" })).status).toBe(401);
    }
    expect(counts.size).toBe(0);
  });

  it("keeps separate counts for two brains on one account", async () => {
    for (let i = 0; i < 4; i++) await call("/count", { token: "wrong", host: "one.test" });
    resetAuthRateLimit(); // the other brain is another Worker, sharing only the limiter
    for (let i = 0; i < 3; i++) await call("/count", { token: "wrong", host: "two.test" });
    expect([...counts.keys()].sort()).toEqual(["one.test:fail:192.0.2.1", "two.test:fail:192.0.2.1"]);
    expect((await call("/count", { token: TOKEN, host: "two.test" })).status).toBe(200);
  });

  it("does nothing without the binding or without an address", async () => {
    for (let i = 0; i < 6; i++) expect((await call("/count", { token: "wrong", ip: "" })).status).toBe(401);
    delete env.AUTH_RATE_LIMITER;
    for (let i = 0; i < 6; i++) expect((await call("/count", { token: "wrong" })).status).toBe(401);
  });

  it("groups an IPv6 subscriber's addresses", () => {
    const of = (ip: string) => clientAddress(new Request("https://x/", { headers: { "CF-Connecting-IP": ip } }));
    expect(of("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2");
    expect(of("2001:db8:1:2::9")).toBe("2001:db8:1:2");
    expect(of("2001:db8::1")).toBe("2001:db8:0:0");
    expect(of("::1")).toBe("0:0:0:0");
    expect(of("192.0.2.1")).toBe("192.0.2.1");
  });
});

// The provider stand-in (vitest.setup.ts) has no /oauth/register, so an allowed
// registration reaches the route table and comes back 404.
describe("client registrations", () => {
  const register = (n: number) => call("/oauth/register", { method: "POST", ip: `198.51.100.${n}` });

  it("limits one address", async () => {
    for (let i = 0; i < 3; i++) expect((await register(1)).status).toBe(404);
    expect((await register(1)).status).toBe(429);
    expect((await register(2)).status).toBe(404);
  });

  it("stops at the daily cap even when requests arrive together, and reopens the next day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-24T12:00:00Z"));
    const statuses = await Promise.all(
      Array.from({ length: MAX_REGISTRATIONS_PER_DAY + 5 }, (_, i) => register(i).then((r) => r.status)),
    );
    expect(statuses.filter((s) => s === 404)).toHaveLength(MAX_REGISTRATIONS_PER_DAY);
    const full = await register(200);
    expect(full.status).toBe(429);
    expect(full.headers.get("Retry-After")).toBe(String(12 * 3600));
    expect((await call("/count", { token: TOKEN })).status).toBe(200);
    vi.setSystemTime(new Date("2026-12-25T00:00:01Z"));
    expect((await register(201)).status).toBe(404);
  });

  const row = () => sqlite.db.prepare(`SELECT day, n FROM oauth_registration_count`).first();

  it("spends no slot on a body that is not JSON", async () => {
    await call("/oauth/register", { method: "POST", body: "nonsense" });
    expect(await row()).toBeNull();
    await register(1);
    expect(await row()).toMatchObject({ n: 1 });
  });

  it("does not let a request from before midnight reset the new day's count", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-25T00:00:01Z"));
    await register(1);
    vi.setSystemTime(new Date("2026-12-24T23:59:59Z"));
    expect((await register(2)).status).toBe(429);
    expect(await row()).toEqual({ day: "2026-12-25", n: 1 });
  });
});
