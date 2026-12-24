import type { Env } from "../env";
import { ensureTenantBootstrap } from "../lib/tenancy";

/**
 * Cloudflare's maximum `list()` page size. Asking for it explicitly keeps the
 * number of round trips low; it does not remove the need to page, because KV
 * decides how much it returns regardless of what was requested.
 */
const LIST_PAGE_LIMIT = 1000;

export interface RevokeResult {
  revoked: number;
  failed: number;
}

/**
 * Delete every `OAUTH_KV` key under the given prefixes.
 *
 * Throws if `list()` fails; a key that cannot be deleted is counted in `failed`.
 */
export async function revokeOAuthKeys(env: Env, prefixes: readonly string[]): Promise<RevokeResult> {
  let revoked = 0;
  let failed = 0;

  for (const prefix of prefixes) {
    // KV `list()` is paginated. A single call returns one page plus a cursor,
    // and a brain with more grants than fit in a page would be *partially*
    // revoked by a one-shot implementation — which is the worst outcome a
    // security action can have, because it reports success while leaving
    // access open. Page until KV says it is done.
    //
    // Deleting keys that earlier pages already returned is safe: the cursor
    // resumes after the last key name it handed out, so removing keys behind
    // it cannot make the scan skip anything ahead of it.
    let cursor: string | undefined;
    do {
      const page = await env.OAUTH_KV.list({ prefix, limit: LIST_PAGE_LIMIT, cursor });
      for (const key of page.keys) {
        // The delete is driven by the key's own name, never by the fact that
        // `list()` handed it over. `prefix` is the only thing that decides,
        // so a scan that came back wider than it was asked for — a widened
        // query, a `prefix` dropped in a refactor, a namespace that answers
        // loosely — still cannot reach `config:overrides`,
        // `migration:embedding` or `integrations:*`.
        //
        // `a_kv_that_over_returns_...` in the route's test drives exactly
        // that: a namespace double that ignores the prefix and returns
        // everything. Without this line it destroys the user's settings and
        // every integration's credentials.
        if (!key.name.startsWith(prefix)) continue;
        try {
          await env.OAUTH_KV.delete(key.name);
          revoked++;
        } catch (e) {
          // Deleting a page is not atomic and there is nothing to roll back
          // to. The honest response is the count that actually went away,
          // not a success claim covering keys that are still there.
          console.error("Revoke failed for OAuth key", key.name, e);
          failed++;
        }
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
  }

  return { revoked, failed };
}

/**
 * Disconnect every AI tool one member authorized through the browser flow.
 *
 * The provider keys both families by user id (`grant:<userId>:<grantId>`,
 * `token:<userId>:<grantId>:<tokenId>`). The trailing colon keeps one id from
 * matching another that merely starts with it. Access tokens must go as well as
 * grants: the provider validates them without checking the grant still exists.
 *
 * Connections the owner made with `AUTH_TOKEN` are stored under the literal id
 * "owner", so those go too when the member is the owner. `mainTokenActive` then
 * says that `AUTH_TOKEN` itself still works: only changing the secret ends that.
 *
 * Never throws. It runs after the new token has been committed, and an error
 * would lose the only copy of that token. `complete: false` means some
 * connections may still be live.
 */
export async function revokeMemberConnections(env: Env, userId: string): Promise<{ complete: boolean; mainTokenActive: boolean }> {
  let mainTokenActive = false;
  try {
    mainTokenActive = (await ensureTenantBootstrap(env)).ownerUserId === userId;
    const ids = mainTokenActive ? [userId, "owner"] : [userId];
    const { failed } = await revokeOAuthKeys(env, ids.flatMap((id) => [`grant:${id}:`, `token:${id}:`]));
    return { complete: failed === 0, mainTokenActive };
  } catch (e) {
    console.error("Listing a member's OAuth connections failed", e);
    return { complete: false, mainTokenActive };
  }
}
