import type { Env } from "../env";

/**
 * What the nightly maintenance passes did, written once per workspace per
 * night by src/index.ts's scheduled() handler and read back by GET
 * /stats/night. Never derived from D1 at read time, see the comment on that
 * route for why (edges has no index to make "since last night" cheap).
 */
export interface NightSummary {
  ranAt: number;
  linksInferred: number;
  insightsProposed: number;
  digestsWritten: number;
  claimsFlagged: number;
  /** How many candidates the when-extraction pass (src/when/pass.ts) judged. */
  whenJudged: number;
  /** Of those, how many were persisted as commitments. */
  whenExtracted: number;
  /** How many permanently-failing entries the pass quarantined this run. */
  whenSkipped: number;
}

export function nightSummaryKey(workspaceId: string): string {
  return `night:${workspaceId}`;
}

/**
 * Writes the whole record in one KV put, never partially. Callers pass every
 * count they have in hand at once, there is no append/patch form, so a pass
 * that threw before this runs simply leaves last night's record in place
 * rather than corrupting it with a half-built one.
 *
 * Never throws: a failed put is logged and swallowed, and the night continues,
 * same as the other nightly passes. The log line is static. The KV key
 * contains the workspace id, and the caught value can repeat it.
 */
export async function recordNightSummary(
  env: Env,
  workspaceId: string,
  counts: Omit<NightSummary, "ranAt">,
): Promise<void> {
  const record: NightSummary = { ranAt: Date.now(), ...counts };
  try {
    await env.OAUTH_KV.put(nightSummaryKey(workspaceId), JSON.stringify(record));
  } catch {
    console.error("Night summary write failed (non-fatal)");
  }
}

/**
 * Reads one workspace's record, or null when nothing was written, the stored
 * value is not a usable record, or the read failed. Never throws. One KV read.
 * A thrown read or parse logs a static line: the KV key contains the workspace
 * id, and the caught value can repeat it.
 */
export async function readNightSummary(env: Env, workspaceId: string): Promise<NightSummary | null> {
  try {
    const raw = await env.OAUTH_KV.get(nightSummaryKey(workspaceId));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    const record = asRecord(parsed);
    if (!record || !isTimestamp(record.ranAt)) return null;
    const counts = readCounts(record);
    if (!counts) return null;
    return { ranAt: record.ranAt, ...counts };
  } catch {
    console.error("Night summary read failed (non-fatal)");
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Absent counts read as 0: a record written before a later pass existed has
 * no field for it. A present value that is not a nonnegative integer
 * invalidates the record rather than being coerced into a count.
 */
function nonnegativeCount(value: unknown): number | null {
  if (value === undefined) return 0;
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  return null;
}

function readCounts(record: Record<string, unknown>): Omit<NightSummary, "ranAt"> | null {
  const linksInferred = nonnegativeCount(record.linksInferred);
  const insightsProposed = nonnegativeCount(record.insightsProposed);
  const digestsWritten = nonnegativeCount(record.digestsWritten);
  const claimsFlagged = nonnegativeCount(record.claimsFlagged);
  const whenJudged = nonnegativeCount(record.whenJudged);
  const whenExtracted = nonnegativeCount(record.whenExtracted);
  const whenSkipped = nonnegativeCount(record.whenSkipped);
  if (
    linksInferred === null
    || insightsProposed === null
    || digestsWritten === null
    || claimsFlagged === null
    || whenJudged === null
    || whenExtracted === null
    || whenSkipped === null
  ) return null;
  return {
    linksInferred,
    insightsProposed,
    digestsWritten,
    claimsFlagged,
    whenJudged,
    whenExtracted,
    whenSkipped,
  };
}
