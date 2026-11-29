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
 *
 * Concurrent refreshes: a token refresh rewrites its grant with a rotated
 * `refreshTokenId`. Writing back a copy read before that refresh would restore
 * the old id and lock the tool out, which is the failure this pass exists to
 * prevent. So each grant is read a second time immediately before the write,
 * the write is built from that fresh copy, and it is skipped if
 * `refreshTokenId` (or `expiresAt`) moved between the two reads. A skipped
 * grant is retried by a later run. src/index.ts also starts the pass only
 * after the request's own response is computed, so it can't race the refresh
 * in the same request. What remains is the time of one KV write; KV is
 * eventually consistent across locations, so this narrows the race rather than
 * closing it.
 *
 * Retries are capped: a run with failed or skipped records waits
 * RETRY_BACKOFF_MS before the next attempt in that isolate and counts one
 * attempt in KV. After MAX_FAILED_RUNS such runs the completion marker is set
 * anyway, recording what was left, and the leftover keys are logged, so a
 * record that keeps failing (say, the free plan's daily KV write limit) can't
 * make every request rescan the OAuth keys.
 */
import type { Env } from "../env";

/** KV key of the completion marker. Prefixed like the Worker's other own keys
 * (`migration:embedding`, `config:overrides`) so it can't collide with the
 * provider's `client:`/`grant:`/`token:` families. */
export const OAUTH_NO_EXPIRY_MIGRATION_KEY = "migration:oauth-no-expiry:v1";

/** KV key counting runs that left failed or skipped records behind. */
export const OAUTH_NO_EXPIRY_ATTEMPTS_KEY = "migration:oauth-no-expiry:attempts";

/** Records rewritten per run. Each costs one KV read and one write (two reads for a grant). */
export const MAX_REWRITES_PER_RUN = 150;

/** Runs with failed or skipped records before the marker is set anyway. */
export const MAX_FAILED_RUNS = 5;

/** How long an isolate waits after such a run before trying again. */
export const RETRY_BACKOFF_MS = 15 * 60_000;

const LIST_PAGE_LIMIT = 1000;
/** Failed or skipped key names kept for the log and the marker. */
const LEFTOVER_KEYS_KEPT = 20;

export interface OAuthNoExpiryMigrationResult {
  clients: number;
  grants: number;
  /** Grants whose refresh token had already expired, left to lapse. */
  expiredGrantsSkipped: number;
  /** Grants a token refresh changed while this run was rewriting them; retried later. */
  changedDuringRewrite: number;
  failed: number;
  /** Up to LEFTOVER_KEYS_KEPT names of failed or changed keys. */
  leftoverKeys: string[];
  /** False when the per-run cap was reached and more records may remain. */
  complete: boolean;
}

type ListedKey = { name: string; expiration?: number };
type GrantRecord = { expiresAt?: number; refreshTokenId?: string };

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

function parseGrant(raw: string): GrantRecord | null {
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" ? v : null;
  } catch {
    return null; // not the provider's shape; not ours to fix
  }
}

/**
 * Run the pass once, regardless of the marker. Exported for tests; normal
 * callers go through ensureOAuthNoExpiryMigration.
 */
export async function migrateOAuthRecordsToNoExpiry(env: Env, now = Date.now()): Promise<OAuthNoExpiryMigrationResult> {
  const kv = env.OAUTH_KV;
  const nowSec = Math.floor(now / 1000);
  const result: OAuthNoExpiryMigrationResult = {
    clients: 0, grants: 0, expiredGrantsSkipped: 0, changedDuringRewrite: 0, failed: 0, leftoverKeys: [], complete: true,
  };
  const leftover = (name: string) => { if (result.leftoverKeys.length < LEFTOVER_KEYS_KEPT) result.leftoverKeys.push(name); };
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
          // A registration is only rewritten by DCR's update endpoint, which
          // this Worker does not use, so there is no concurrent writer to lose.
          budget--;
          await kv.put(key.name, raw);
          result.clients++;
          continue;
        }
        const grant = parseGrant(raw);
        if (!grant || grant.expiresAt === undefined) continue; // auth-code window, see module comment
        if (grant.expiresAt <= nowSec) { result.expiredGrantsSkipped++; continue; }
        budget--;
        // Re-read immediately before writing and build the write from that
        // copy: a refresh that landed since the first read rotated
        // refreshTokenId, and writing the older copy back would revoke the
        // tool's current refresh token (see module comment).
        const freshRaw = await kv.get(key.name);
        if (freshRaw === null) continue;
        const fresh = parseGrant(freshRaw);
        if (!fresh) continue;
        if (fresh.refreshTokenId !== grant.refreshTokenId || fresh.expiresAt !== grant.expiresAt) {
          result.changedDuringRewrite++;
          leftover(key.name);
          continue;
        }
        delete fresh.expiresAt;
        await kv.put(key.name, JSON.stringify(fresh));
        result.grants++;
      } catch (e) {
        console.error("OAuth no-expiry migration: rewriting", key.name, "failed:", e);
        result.failed++;
        leftover(key.name);
      }
    }
  }
  return result;
}

/** Per-isolate latch: once the marker has been seen (or written), skip even the
 * marker read for the rest of this isolate's life. A run in flight is shared. */
let latch: "done" | Promise<void> | undefined;
/** No new run in this isolate before this time (ms), after a run that left records behind. */
let retryAfter = 0;

/** Test-only: forget the latch and backoff so a test can exercise a fresh isolate. */
export function resetOAuthNoExpiryMigrationLatch(): void {
  latch = undefined;
  retryAfter = 0;
}

async function readAttempts(kv: KVNamespace): Promise<number> {
  const raw = await kv.get(OAUTH_NO_EXPIRY_ATTEMPTS_KEY).catch(() => null);
  const n = raw === null ? 0 : Number(raw);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Run the pass if this brain has not completed it yet. Never throws: a failure
 * is logged and retried after RETRY_BACKOFF_MS, at most MAX_FAILED_RUNS times.
 */
export function ensureOAuthNoExpiryMigration(env: Env): Promise<void> {
  if (latch === "done") return Promise.resolve();
  if (latch) return latch;
  if (Date.now() < retryAfter) return Promise.resolve();
  const kv = env.OAUTH_KV;
  const run = (async () => {
    try {
      if (await kv.get(OAUTH_NO_EXPIRY_MIGRATION_KEY)) { latch = "done"; return; }
      const r = await migrateOAuthRecordsToNoExpiry(env);
      const leftBehind = r.failed + r.changedDuringRewrite;
      console.log(
        `OAuth no-expiry migration: updated ${r.clients} client and ${r.grants} grant record(s)` +
          (r.expiredGrantsSkipped ? `, left ${r.expiredGrantsSkipped} already-expired grant(s)` : "") +
          (r.changedDuringRewrite ? `, ${r.changedDuringRewrite} changed by a refresh mid-rewrite (retrying later)` : "") +
          (r.failed ? `, ${r.failed} failed` : "") +
          (r.complete ? "" : "; more remain, continuing on the next run"),
      );

      if (leftBehind === 0) {
        if (!r.complete) { latch = undefined; return; } // per-run cap only: carry on next request
        await kv.put(OAUTH_NO_EXPIRY_MIGRATION_KEY, JSON.stringify({ at: Date.now(), clients: r.clients, grants: r.grants }));
        latch = "done";
        return;
      }

      const attempts = (await readAttempts(kv)) + 1;
      if (attempts >= MAX_FAILED_RUNS) {
        console.error(
          `OAuth no-expiry migration: giving up after ${attempts} runs with records left behind. ` +
            `These keys still carry an expiry and their connections may need reconnecting: ${r.leftoverKeys.join(", ")}`,
        );
        await kv.put(OAUTH_NO_EXPIRY_MIGRATION_KEY, JSON.stringify({ at: Date.now(), gaveUp: true, attempts, leftoverKeys: r.leftoverKeys }));
        latch = "done";
        return;
      }
      // Best effort: if KV refuses writes, this isolate's backoff still holds.
      await kv.put(OAUTH_NO_EXPIRY_ATTEMPTS_KEY, String(attempts), { expirationTtl: 7 * 86_400 }).catch(() => {});
      retryAfter = Date.now() + RETRY_BACKOFF_MS;
      latch = undefined;
    } catch (e) {
      console.error("OAuth no-expiry migration failed (will retry later):", e);
      retryAfter = Date.now() + RETRY_BACKOFF_MS;
      latch = undefined;
    }
  })();
  latch = run;
  return run;
}
