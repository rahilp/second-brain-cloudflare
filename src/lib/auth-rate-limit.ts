import type { Env } from "../env";
import { authorizeErrorHtml } from "../oauth/pages";
import { json } from "./http";
import { extractToken, wasVerifiedHere } from "./identity";

/**
 * Limits on what someone without a credential can make this Worker do.
 *
 * Failed sign-ins: only attempts that could be guesses are limited, meaning the
 * sign-in form and long-lived bearer tokens. OAuth access tokens and refreshes
 * are exempt, because hosted clients share outgoing addresses and one person's
 * stale connection must not pause everyone else's. A bearer token this isolate
 * has already verified is exempt for the same reason.
 *
 * The threshold lives in wrangler.jsonc (`ratelimits`). It is approximate by
 * design: the limiter counts per Cloudflare location, and each isolate learns of
 * a pause from its own next failure. A deployment without the binding, or a
 * request without an address (local development), is not limited.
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

// Cloudflare shares a limiter namespace between every Worker on the account that
// uses the same id, so the host keeps two brains from spending each other's allowance.
async function overLimit(request: Request, env: Env, key: string): Promise<boolean> {
  if (!env.AUTH_RATE_LIMITER) return false;
  try {
    return !(await env.AUTH_RATE_LIMITER.limit({ key: `${new URL(request.url).host}:${key}` })).success;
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

/** The long-lived bearer token on a request, or null for none or for an OAuth access token (`user:grant:secret`). */
function staticBearer(request: Request): string | null {
  const token = extractToken(request);
  return token && token.split(":").length !== 3 ? token : null;
}

function isSignInForm(request: Request): boolean {
  return request.method === "POST" && new URL(request.url).pathname === "/oauth/authorize";
}

/** The 429 for an address that recently failed too often, or null to go ahead. */
export async function blockedResponse(request: Request): Promise<Response | null> {
  if (blockedUntil.size === 0) return null;
  const address = clientAddress(request);
  const until = address === null ? undefined : blockedUntil.get(address);
  if (until === undefined) return null;
  const left = until - Date.now();
  if (left <= 0) {
    blockedUntil.delete(address!);
    return null;
  }
  if (!isSignInForm(request)) {
    const token = staticBearer(request);
    if (!token || await wasVerifiedHere(token)) return null;
  }
  return tooManyRequests(request, "Too many failed sign-ins. Wait a minute and try again.", Math.ceil(left / 1000));
}

/** Count a response that refused a sign-in attempt. Every other response is ignored. */
export async function countAuthFailure(request: Request, response: Response, env: Env): Promise<void> {
  if (response.status !== 401 || !(isSignInForm(request) || staticBearer(request))) return;
  const address = clientAddress(request);
  if (!address || !(await overLimit(request, env, `fail:${address}`))) return;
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
  if (address && await overLimit(request, env, `register:${address}`)) {
    return tooManyRequests(request, "Too many new connections. Wait a minute and try again.", 60);
  }
  const { initializeDatabase } = await import("../db/init");
  await initializeDatabase(env);
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  // One row and one statement: D1 serializes writes, so concurrent requests
  // cannot both take the last slot. No row comes back once the day is full, or
  // for a request that straddled midnight and still carries yesterday's date.
  // A slot is not handed back if the provider then rejects the metadata: that
  // would let a stream of bad requests write to D1 without limit.
  const claimed = await env.DB.prepare(
    `INSERT INTO oauth_registration_count (id, day, n) VALUES (1, ?, 1)
     ON CONFLICT(id) DO UPDATE SET n = CASE WHEN day = excluded.day THEN n + 1 ELSE 1 END, day = excluded.day
     WHERE day < excluded.day OR (day = excluded.day AND n < ?)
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
