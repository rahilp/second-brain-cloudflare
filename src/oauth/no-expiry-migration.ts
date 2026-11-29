/**
 * One-time rescue for OAuth records written with an expiry (4.0.4).
 *
 * Before 4.0.4, `OAuthProvider` in src/index.ts ran on the library defaults of
 * `@cloudflare/workers-oauth-provider@0.8.x`:
 *
 * - `clientRegistrationTTL` = 90 days. Each `client:<clientId>` written by
 *   `/oauth/register` got a KV `expirationTtl` of 90 days. When it lapses, KV
 *   drops the registration, the next refresh fails with `invalid_client`, and
 *   the AI tool's connection stops working with no warning.
 * - `refreshTokenTTL` = 30 days, absolute. A grant's `expiresAt` is set once,
 *   when the code is exchanged, and refreshing does not move it, so each
 *   `grant:<userId>:<grantId>` also carried a KV `expiration` and the refresh
 *   path refuses it ("Refresh token has expired") once `expiresAt` passes.
 *
 * src/index.ts now sets both options to `undefined`, which makes new records
 * permanent. This pass rewrites the records written before that, so the
 * connections people already made survive too:
 *
 * - `client:*` with a KV expiration: rewritten unchanged, without one.
 * - `grant:*` whose record has an `expiresAt` still in the future: rewritten
 *   without `expiresAt` and without a KV expiration. A grant whose `expiresAt`
 *   has already passed is left to expire: it was already refused, and the
 *   person has to reconnect that tool either way.
 * - A grant with no `expiresAt` is left alone. That includes one still in the
 *   10-minute authorization-code window, whose short KV TTL is deliberate and
 *   is replaced by the library itself when the code is exchanged.
 * - `token:*` (access tokens, one hour) are not touched. Refreshing mints new
 *   ones; making them permanent would only widen what a leaked one can do.
 *
 * Idempotent: a record already without an expiry is skipped by its `list()`
 * entry alone (no read, no write), so a second run, or two isolates running at
 * once, rewrite nothing new. A completion marker stops later runs from
 * scanning at all.
 *
 * Bounded: one run rewrites at most MAX_REWRITES_PER_RUN records, so it fits in
 * a single request's subrequest budget alongside the request's own work. A run
 * that hits the cap does not set the marker, and the next request
 * picks up where KV's listing now stands.
 */
import type { Env } from "../env";

/** KV key of the completion marker. Prefixed like the Worker's other own keys
 * (`migration:embedding`, `config:overrides`) so it can't collide with the
 * provider's `client:`/`grant:`/`token:` families. */
export const OAUTH_NO_EXPIRY_MIGRATION_KEY = "migration:oauth-no-expiry:v1";

/** Records rewritten per run. Each costs one KV read and one write. */
export const MAX_REWRITES_PER_RUN = 150;

const LIST_PAGE_LIMIT = 1000;

export interface OAuthNoExpiryMigrationResult {
  clients: number;
  grants: number;
  /** Grants whose refresh token had already expired, left to lapse. */
  expiredGrantsSkipped: number;
  failed: number;
  /** False when the per-run cap was reached and more records may remain. */
  complete: boolean;
}

type ListedKey = { name: string; expiration?: number };

async function* listKeys(kv: KVNamespace, prefix: string): AsyncGenerator<ListedKey> {
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix, limit: LIST_PAGE_LIMIT, cursor });
    for (const key of page.keys) {
      // Driven by the key's own name, never by the fact list() returned it, so
      // a listing that comes back wider than asked can't reach the Worker's
      // own keys (same guard as src/routes/oauth-revoke.ts).
      if (key.name.startsWith(prefix)) yield key as ListedKey;
    }
    cursor = page.list_complete ? undefined : (page as { cursor?: string }).cursor;
  } while (cursor);
}

/**
 * Run the pass once, regardless of the marker. Exported for tests and for
 * the manual route; normal callers go through ensureOAuthNoExpiryMigration.
 */
export async function migrateOAuthRecordsToNoExpiry(env: Env, now = Date.now()): Promise<OAuthNoExpiryMigrationResult> {
  const kv = env.OAUTH_KV;
  const nowSec = Math.floor(now / 1000);
  const result: OAuthNoExpiryMigrationResult = { clients: 0, grants: 0, expiredGrantsSkipped: 0, failed: 0, complete: true };
  let budget = MAX_REWRITES_PER_RUN;

  outer: for (const prefix of ["client:", "grant:"] as const) {
    for await (const key of listKeys(kv, prefix)) {
      // Already permanent: nothing to do, and no read spent finding that out.
      if (key.expiration === undefined) continue;
      if (budget <= 0) { result.complete = false; break outer; }
      try {
        const raw = await kv.get(key.name);
        if (raw === null) continue; // lapsed between list() and get()
        if (prefix === "client:") {
          budget--;
          await kv.put(key.name, raw);
          result.clients++;
          continue;
        }
        let grant: { expiresAt?: number };
        try { grant = JSON.parse(raw); } catch { continue; } // not the provider's shape; not ours to fix
        if (grant.expiresAt === undefined) continue; // auth-code window, see module comment
        if (grant.expiresAt <= nowSec) { result.expiredGrantsSkipped++; continue; }
        budget--;
        delete grant.expiresAt;
        await kv.put(key.name, JSON.stringify(grant));
        result.grants++;
      } catch (e) {
        console.error("OAuth no-expiry migration: rewriting", key.name, "failed:", e);
        result.failed++;
      }
    }
  }
  return result;
}

/** Per-isolate latch: once the marker has been seen (or written), skip even the
 * marker read for the rest of this isolate's life. A run in flight is shared. */
let latch: "done" | Promise<void> | undefined;

/** Test-only: forget the latch so a test can exercise a fresh isolate. */
export function resetOAuthNoExpiryMigrationLatch(): void {
  latch = undefined;
}

/**
 * Run the pass if this brain has not completed it yet. Never throws: a failure
 * is logged and retried by the next request.
 */
export function ensureOAuthNoExpiryMigration(env: Env): Promise<void> {
  if (latch === "done") return Promise.resolve();
  if (latch) return latch;
  const run = (async () => {
    try {
      if (await env.OAUTH_KV.get(OAUTH_NO_EXPIRY_MIGRATION_KEY)) { latch = "done"; return; }
      const r = await migrateOAuthRecordsToNoExpiry(env);
      console.log(
        `OAuth no-expiry migration: updated ${r.clients} client and ${r.grants} grant record(s)` +
          (r.expiredGrantsSkipped ? `, left ${r.expiredGrantsSkipped} already-expired grant(s)` : "") +
          (r.failed ? `, ${r.failed} failed` : "") +
          (r.complete ? "" : "; more remain, continuing on the next run"),
      );
      if (r.complete && r.failed === 0) {
        await env.OAUTH_KV.put(OAUTH_NO_EXPIRY_MIGRATION_KEY, JSON.stringify({ at: Date.now(), clients: r.clients, grants: r.grants }));
        latch = "done";
        return;
      }
      latch = undefined;
    } catch (e) {
      console.error("OAuth no-expiry migration failed (will retry):", e);
      latch = undefined;
    }
  })();
  latch = run;
  return run;
}
