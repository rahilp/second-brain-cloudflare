import type { Env } from "../env";
import { authorizeErrorHtml } from "../oauth/pages";
import { json } from "./http";

/**
 * Limits on what someone without a credential can make this Worker do.
 *
 * Only failures and client registrations are counted, so a signed-in tool never
 * spends the allowance however busy it is. The limiter's threshold lives in
 * wrangler.jsonc (`ratelimits`), and it applies per address and per Cloudflare
 * location. A deployment without the binding, or a request without an address
 * (local development), is not limited.
 */

const BLOCK_MS = 60_000;
const MAX_TRACKED = 1000;

/**
 * Registrations allowed per UTC day. Each one is a KV write, and the free plan
 * allows 1,000 a day across the account, after which connected tools can no
 * longer refresh their tokens. The limiter cannot protect a daily quota: its
 * longest window is a minute.
 */
export const MAX_REGISTRATIONS_PER_DAY = 100;

/** Addresses over the limit, so their next requests cost no D1 or KV reads in this isolate. */
const blockedUntil = new Map<string, number>();

/** Test seam: the map above is module-scoped. */
export function resetAuthRateLimit(): void {
  blockedUntil.clear();
}

/** The caller's address, with IPv6 cut to its /64: one subscriber usually holds all of it. */
export function clientAddress(request: Request): string | null {
  const ip = request.headers.get("CF-Connecting-IP")?.trim().toLowerCase();
  if (!ip) return null;
  if (!ip.includes(":") || ip.includes(".")) return ip;
  const [head, tail] = ip.split("::");
  const left = head ? head.split(":") : [];
  if (tail !== undefined) {
    const right = tail ? tail.split(":") : [];
    while (left.length + right.length < 8) left.push("0");
    left.push(...right);
  }
  return left.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":");
}

async function overLimit(env: Env, key: string): Promise<boolean> {
  if (!env.AUTH_RATE_LIMITER) return false;
  try {
    return !(await env.AUTH_RATE_LIMITER.limit({ key })).success;
  } catch (e) {
    console.error("Rate limiter unavailable (allowing the request):", e);
    return false;
  }
}

export function tooManyRequests(request: Request, message: string, retryAfterSeconds: number): Response {
  const isPage = new URL(request.url).pathname === "/oauth/authorize";
  const res = isPage
    ? new Response(authorizeErrorHtml(message, "rate_limited"), {
        status: 429, headers: { "Content-Type": "text/html; charset=utf-8" },
      })
    : json({ ok: false, error: "rate_limited", message, error_description: message }, 429);
  res.headers.set("Retry-After", String(retryAfterSeconds));
  return res;
}

/** The 429 for an address that recently failed too often, or null to go ahead. */
export function blockedResponse(request: Request): Response | null {
  if (request.method === "OPTIONS") return null;
  const address = clientAddress(request);
  const until = address === null ? undefined : blockedUntil.get(address);
  if (until === undefined) return null;
  const left = until - Date.now();
  if (left <= 0) {
    blockedUntil.delete(address!);
    return null;
  }
  return tooManyRequests(request, "Too many failed sign-ins. Wait a minute and try again.", Math.ceil(left / 1000));
}

/** Count a response that refused a credential. Every other response is ignored. */
export async function countAuthFailure(request: Request, response: Response, env: Env): Promise<void> {
  // A 401 with no Authorization header is how an MCP client discovers where to
  // sign in, not a failed attempt. The OAuth endpoints carry credentials in the body.
  const refused = new URL(request.url).pathname.startsWith("/oauth/")
    ? response.status === 400 || response.status === 401
    : response.status === 401 && request.headers.has("Authorization");
  if (!refused) return;
  const address = clientAddress(request);
  if (!address || !(await overLimit(env, `fail:${address}`))) return;
  const now = Date.now();
  if (blockedUntil.size >= MAX_TRACKED) {
    for (const [key, until] of blockedUntil) if (until <= now) blockedUntil.delete(key);
    if (blockedUntil.size >= MAX_TRACKED) blockedUntil.clear();
  }
  blockedUntil.set(address, now + BLOCK_MS);
}

/** The 429 for a client registration over either limit, or null after claiming a slot. */
export async function claimRegistration(request: Request, env: Env): Promise<Response | null> {
  const address = clientAddress(request);
  if (address && await overLimit(env, `register:${address}`)) {
    return tooManyRequests(request, "Too many new connections. Wait a minute and try again.", 60);
  }
  const { initializeDatabase } = await import("../db/init");
  await initializeDatabase(env);
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  // One row and one statement: D1 serializes writes, so concurrent requests
  // cannot both take the last slot. No row comes back once the day is full.
  const claimed = await env.DB.prepare(
    `INSERT INTO oauth_registration_count (id, day, n) VALUES (1, ?, 1)
     ON CONFLICT(id) DO UPDATE SET n = CASE WHEN day = excluded.day THEN n + 1 ELSE 1 END, day = excluded.day
     WHERE day <> excluded.day OR n < ?
     RETURNING n`,
  ).bind(today, MAX_REGISTRATIONS_PER_DAY).first<{ n: number }>();
  if (claimed) return null;
  const secondsLeft = Math.ceil((Date.parse(`${today}T00:00:00Z`) + 86_400_000 - now) / 1000);
  return tooManyRequests(
    request,
    "This brain has reached its limit of new connections for today. Tools already connected keep working.",
    secondsLeft,
  );
}
