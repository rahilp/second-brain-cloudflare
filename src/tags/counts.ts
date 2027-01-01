import type { Config } from "../config";
import type { Env } from "../env";
import type { ScopeClause } from "../lib/scope";
import { sha256Hex } from "../prompt-capsule/etag";

// #490: the brief's seven-day window moves even without writes. Check age on
// read too: a stale KV replica must not extend the lifetime of a snapshot.
const MAX_AGE_SECONDS = 60 * 60;

type TagCount = { tag: string; count: number };
type TagCounts = { topics: TagCount[]; digestCandidates?: TagCount[] };

function validCounts(rows: unknown): rows is TagCount[] {
  return Array.isArray(rows) && rows.every(row =>
    typeof row?.tag === "string" && Number.isSafeInteger(row.count) && row.count > 0);
}

// Cache the final ranking for the exact readable set. Merging per-workspace
// top fives would miss a tag that ranks sixth everywhere but first overall.
// The brief's bindings include the project filter and its expanded aliases.
export async function cachedTagCounts(
  env: Env, scope: ScopeClause, panel: "brief" | { stats: Readonly<Config> },
  load: () => Promise<TagCounts>,
): Promise<TagCounts> {
  const now = Date.now();
  const settings = panel === "brief" ? "brief" : [
    "stats", panel.stats.COMPRESSION_MIN_AGE_MS, panel.stats.COMPRESSION_MIN_RECALL,
    panel.stats.COMPRESSION_IMPORTANCE_THRESHOLD,
  ];
  const key = "tag-counts:v1:" + await sha256Hex(JSON.stringify([settings, scope.clause, scope.bindings]));
  try {
    const hit = await env.OAUTH_KV.get<{ at: number; data: TagCounts }>(key, "json");
    if (hit && Number.isFinite(hit.at) && hit.at <= now && now - hit.at < MAX_AGE_SECONDS * 1000
      && validCounts(hit.data?.topics) && (panel === "brief" || validCounts(hit.data.digestCandidates))) {
      return hit.data;
    }
  } catch { /* KV unavailable or malformed: read D1. */ }

  const data = await load();
  try {
    await env.OAUTH_KV.put(key, JSON.stringify({ at: now, data }), { expirationTtl: MAX_AGE_SECONDS });
  } catch { /* A failed cache fill must not lose the D1 result. */ }
  return data;
}
