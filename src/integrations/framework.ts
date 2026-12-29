/**
 * Second Brain — integration framework.
 *
 * Provider-agnostic machinery for mirroring external sources into memory.
 * Each provider (src/integrations/<provider>.ts) supplies an
 * IntegrationProvider; the registry in src/integrations/index.ts wires them
 * together so the Worker's routes, cron, and settings UI never hardcode a
 * provider.
 *
 * Design notes:
 * - All integration state (token, account info, item↔entry map) lives in
 *   OAUTH_KV under `integrations:<provider>` — one JSON blob per provider. KV
 *   is deliberate: the namespace is already provisioned in every deployment,
 *   so shipping a provider is a pure code deploy with no schema migration, and
 *   the access pattern (read once at sync start, write once at the end) is
 *   exactly what KV wants.
 * - Synced items are MIRRORS: the external tool is the source of truth. Every
 *   sync replaces a mirrored entry's content wholesale, dedupe is by external
 *   item id (the itemMap), and an item that disappears upstream deletes its
 *   mirror. Mirrors therefore bypass captureEntry's duplicate/contradiction
 *   pipeline — MirrorStore below is the narrow write surface a sync needs,
 *   implemented by index.ts.
 * - Sync work per call is bounded (Workers subrequest limits, especially on
 *   the free plan). Outcomes report `remaining` so callers loop until it hits
 *   0 — same pattern as POST /vectorize-pending.
 */

export interface IntegrationEnv {
  OAUTH_KV: KVNamespace;
}

// ─── Provider interface ───────────────────────────────────────────────────────
// The whole contract a new provider must implement. Deliberately thin: how a
// provider lists changes, fetches content, and detects deletions is private to
// it — sync semantics differ too much between APIs (Notion: full listing +
// completeness-gated deletion sweep; cursor-native APIs: incremental exports)
// to abstract further from one data point.

export interface IntegrationProvider {
  id: string;   // registry key, entry `source` value, and URL segment (/integrations/<id>/…)
  name: string; // display name for the settings UI
  // Optional presentational hints for the settings UI (registry-driven cards).
  connectLabel?: string;       // input label, e.g. "Paste your secret iCal URL"
  connectPlaceholder?: string; // input placeholder
  connectHint?: string;        // where to find the secret (may contain safe HTML)
  category?: string;           // settings-UI grouping id: "knowledge" | "calendar" | "email"
  // Validate a pasted token against the provider's API; returns an account /
  // workspace label for the UI's "Connected to …" confirmation. Throws with a
  // user-presentable message when the token is rejected.
  validateToken(token: string): Promise<string>;
  // Run one bounded sync batch against the stored record.
  sync(env: IntegrationEnv, store: MirrorStore): Promise<SyncOutcome>;
}

export type SyncOutcome =
  | { ok: true; created: number; updated: number; deleted: number; failed: number; remaining: number; total: number; skipped?: number }
  | { ok: false; error: string };

// ─── Integration record (the KV blob) ─────────────────────────────────────────

export interface ItemMapEntry {
  entryId: string; // the mirrored entry's id in D1
  version: string; // the item's change marker (e.g. Notion's last_edited_time) when mirrored
  skipped?: boolean; // mapped, but the owner deleted the memory; do not recreate it
}

export interface IntegrationRecord {
  provider: string;
  authKind: "token"; // "oauth2" reserved for future providers that require it
  credentials: { token: string };
  config: Record<string, unknown>; // escape hatch for future per-provider options
  status: "connected" | "error";
  workspaceName: string | null;
  lastSyncedAt: number | null;
  lastSyncError: string | null;
  itemMap: Record<string, ItemMapEntry>;
  /**
   * Set while a disconnect purge is paging through the item map; syncs skip the record. Carries
   * the running totals, plus the cursor this page was computed from (`fromCursor`, undefined for
   * the first page) and the cursor it handed back (`nextCursor`, undefined once done): a repeated
   * call whose own cursor matches `fromCursor` is the same page again (its response was lost) and
   * must return this same state rather than reprocessing and double-counting it.
   */
  disconnecting?: { purged: number; skipped: number; fromCursor?: string; nextCursor?: string };
  createdAt: number;
  updatedAt: number;
}

// The one narrowing rule for a mirror layer, on both the read and write side:
// anything that isn't the exact literal "company" is personal. Extracted so
// every call site agrees by construction rather than by everyone typing the
// same ternary — the divergence the union type otherwise can't catch.
export function narrowMirrorLayer(value: unknown): "company" | "personal" {
  return value === "company" ? "company" : "personal";
}

// Prefixed so integration keys coexist with workers-oauth-provider's own
// token:/grant:/client: keys in the same namespace.
const INTEGRATIONS_KEY_PREFIX = "integrations:";

export async function loadIntegration(env: IntegrationEnv, provider: string): Promise<IntegrationRecord | null> {
  const raw = await env.OAUTH_KV.get(`${INTEGRATIONS_KEY_PREFIX}${provider}`);
  if (!raw) return null;
  try {
    const record = JSON.parse(raw) as any;
    // Migrate pre-registry blobs (first Notion release): pageMap/lastEdited →
    // itemMap/version. Persisted back on the next save; losing the map would
    // duplicate every mirror on the following sync.
    if (record.pageMap && !record.itemMap) {
      record.itemMap = Object.fromEntries(
        Object.entries(record.pageMap as Record<string, any>).map(([id, v]) => [
          id,
          { entryId: v.entryId, version: v.version ?? v.lastEdited ?? "" },
        ])
      );
      delete record.pageMap;
    }
    record.itemMap ??= {};
    return record as IntegrationRecord;
  } catch {
    return null;
  }
}

// Create-or-replace, for connect only — partial updates go through updateIntegration.
export async function saveIntegration(env: IntegrationEnv, record: IntegrationRecord): Promise<void> {
  await env.OAUTH_KV.put(`${INTEGRATIONS_KEY_PREFIX}${record.provider}`, JSON.stringify(record));
}

// The ONLY way to update part of an existing record. Every writer that held a
// record across awaited work and saved it back clobbered whatever landed in
// between — a mid-sync layer change most damagingly (#348). Reading fresh at
// save time shrinks the lost-update window from "the whole sync" to "the gap
// between this read and this put"; KV has no compare-and-swap, so the gap
// cannot be closed entirely, only made vanishingly small.
export async function updateIntegration(
  env: IntegrationEnv,
  provider: string,
  mutate: (record: IntegrationRecord) => void,
): Promise<IntegrationRecord | null> {
  const record = await loadIntegration(env, provider);
  if (!record) return null;
  mutate(record);
  await saveIntegration(env, record);
  return record;
}

// A sync's itemMap writes as deltas over its read snapshot (#348). The persisted
// write is the deltas, applied to a freshly read record; `get` is the sync's
// own working view (snapshot + earlier puts/deletes this run), which later
// iterations need to see just as the old in-place writes let them — a repeated
// key must update the mirror it just created, and a deleted one must not be
// deleted twice. Record only successful operations.
export class ItemMapDeltas {
  // Item ids are arbitrary upstream strings, so nothing here may treat a plain
  // object's inherited members ("constructor", "__proto__", ...) as entries:
  // pending state is Map/Set, and the snapshot is read by own property only.
  private puts = new Map<string, ItemMapEntry>();
  private deletes = new Set<string>();

  constructor(private snapshot: Record<string, ItemMapEntry>) {}

  get(key: string): ItemMapEntry | undefined {
    if (this.deletes.has(key)) return undefined;
    const put = this.puts.get(key);
    if (put) return put;
    return Object.hasOwn(this.snapshot, key) ? this.snapshot[key] : undefined;
  }

  put(key: string, entry: ItemMapEntry): void {
    this.deletes.delete(key);
    this.puts.set(key, entry);
  }

  delete(key: string): void {
    this.puts.delete(key);
    this.deletes.add(key);
  }

  applyTo(itemMap: Record<string, ItemMapEntry>): void {
    // defineProperty, not assignment: `itemMap["__proto__"] = x` would rewire
    // the prototype instead of creating the key.
    for (const [key, entry] of this.puts) {
      Object.defineProperty(itemMap, key, { value: entry, enumerable: true, writable: true, configurable: true });
    }
    for (const key of this.deletes) delete itemMap[key];
  }
}

export async function deleteIntegration(env: IntegrationEnv, provider: string): Promise<void> {
  await env.OAUTH_KV.delete(`${INTEGRATIONS_KEY_PREFIX}${provider}`);
}

// Connection status for the settings UI. Never exposes credentials — the token
// is write-only from the dashboard's perspective. Presentational hints pass
// through only when set, so providers that omit them (Notion) are unchanged.
export function integrationStatus(
  provider: Pick<IntegrationProvider, "id" | "name" | "connectLabel" | "connectPlaceholder" | "connectHint" | "category">,
  record: IntegrationRecord | null,
) {
  return {
    provider: provider.id,
    name: provider.name,
    connected: record !== null,
    status: record?.status ?? null,
    workspaceName: record?.workspaceName ?? null,
    lastSyncedAt: record?.lastSyncedAt ?? null,
    lastSyncError: record?.lastSyncError ?? null,
    itemCount: record ? Object.keys(record.itemMap).length : 0,
    // Connection provenance. `mirrorWorkspace` is NARROWED here rather than
    // passed through, exactly as mirrorWriteContext narrows it: `config` is a
    // Record<string, unknown> escape hatch, and anything that is not "company"
    // is personal-by-default on the write path — so the readout has to agree
    // with the writer rather than with the blob.
    mirrorWorkspace: narrowMirrorLayer(record?.config?.mirrorWorkspace),
    // The id, not the name. Resolving it needs D1 and the caller's own team
    // scope, neither of which this module has; the route swaps it for a name
    // and drops the id before the response leaves (src/routes/integrations.ts).
    connectedByUserId: typeof record?.config?.connectedByUserId === "string" ? record.config.connectedByUserId : null,
    connectedAt: record?.createdAt ?? null,
    ...(provider.connectLabel ? { connectLabel: provider.connectLabel } : {}),
    ...(provider.connectPlaceholder ? { connectPlaceholder: provider.connectPlaceholder } : {}),
    ...(provider.connectHint ? { connectHint: provider.connectHint } : {}),
    ...(provider.category ? { category: provider.category } : {}),
  };
}

// ─── Mirror store ─────────────────────────────────────────────────────────────
// The write primitives a sync needs against the memory store. Implemented by
// index.ts (which owns storeEntry/forgetEntry); injected so this module never
// imports from index.ts (no circular dependency).

export interface MirrorStore {
  // Insert a new entry and return its id.
  createEntry(content: string, tags: string[], source: string): Promise<string>;
  // Replace an entry's content wholesale (re-embed): "updated" on success, "not_found" when the
  // entry is genuinely gone (a mapped item is then marked skipped rather than recreated), "busy"
  // when the row is still there but every compare-and-set attempt lost the race (round 2
  // adversary, ADV-8 exhaustion: a caller that read "busy" as "gone" and re-created the mirror
  // duplicated the memory). The caller must leave its item map untouched on "busy" so the next
  // sync retries the same row rather than orphaning it under a second, freshly created copy.
  updateEntry(entryId: string, content: string): Promise<"updated" | "not_found" | "busy">;
  // Permanently delete an entry and its vectors.
  deleteEntry(entryId: string): Promise<void>;
  // Which of these ids are live rows again (restored from Trash). Optional so unit-test
  // stores can omit it; the real mirror store implements it as one batched lookup.
  liveEntryIds?(entryIds: string[]): Promise<string[]>;
}

/** True when a mapped item should be ingested: new, edited, or skipped and live again. */
export function mappedItemNeedsSync(
  mapped: ItemMapEntry | undefined,
  version: string,
  liveSkippedIds?: ReadonlySet<string>,
): boolean {
  if (!mapped || mapped.version !== version) return true;
  return mapped.skipped === true && !!liveSkippedIds?.has(mapped.entryId);
}

/** Skipped map entries whose rows are live again, in one store lookup when any exist. */
export async function restoredSkippedIds(
  itemMap: Record<string, ItemMapEntry>,
  store: MirrorStore,
): Promise<Set<string>> {
  if (!store.liveEntryIds) return new Set();
  const ids: string[] = [];
  for (const key of Object.keys(itemMap)) {
    const entry = itemMap[key];
    if (entry?.skipped) ids.push(entry.entryId);
  }
  if (!ids.length) return new Set();
  try {
    return new Set(await store.liveEntryIds(ids));
  } catch (e) {
    // Catch-up is best-effort: a failed lookup must not abort the rest of the sync.
    console.error("Restored skipped-id lookup failed (non-fatal):", e);
    return new Set();
  }
}
