import type { Env } from "../env";
import {
  D1_MAX_BOUND_PARAMS,
  KEYWORD_MAX_TOKENS,
  QUERY_SATURATION_FRACTION,
  VECTORIZE_GET_BY_IDS_BATCH,
  RECALL_BLOCK,
  RECALL_DEEP_POOL_SIZE,
  RECALL_POOL_SIZE,
  STANDING_MAX_FIRES,
  VECTORIZE_WORKSPACE_FILTER_UNSUPPORTED_KV_KEY,
} from "../constants";
import { isRerankMode, resolveConfig, type Config, type RerankMode } from "../config";
import { embed, embedMany } from "../lib/ai";
import type { Identity } from "../lib/identity";
import { lookupActorLabels, resolveActorLabel } from "../lib/actors";
import { layerOf, readScopeWorkspaces, scopeWhereForIdRead, scopeWhereForRead } from "../lib/scope";
import { expandGraph } from "../graph/traverse";
import type { GraphNeighbor } from "../graph/types";
import { KIND_VALUES, type MemoryKind } from "../memory/kind";
import { parseTimePhrase } from "../text/temporal";
import { CONTENT_LIKE_ESCAPE, contentLikePattern } from "../text/like";
import { distillToRareTerms, inferQueryTagSignals, scopedEntryTotal, type DistilledQuery, type TimeBounds } from "./distill";
import { synthesizeInsight } from "./insight";
import { hasStaleAsOf, isHiddenRetractedSystemEntry, visibleUnlessHiddenRetractedSql } from "../memory/stale";
import { cosineSim, mmrRerank, queryTagOverlap, rerankWithTimeDecay, rerankWithTimeDecayTraced, type RankMultipliers, type VectorizeMatch } from "./math";
import { rrfFuse } from "./rrf";
import { computeCompoundStale } from "./compound-stale";
import { exactQueryMatchCount, GRAPH_SLOT_INDEX, GRAPH_SLOT_INDICES, graphSeedLimit, lexicalSeedLimit, RECALL_SEED_TOPK, scoreLinkedEvidence } from "./neighborhood";
import { queryCoverage } from "./neighborhood";
import { buildQueryProfile, DEFAULT_EMBEDDING_QUERY_MODE, embeddingInput } from "./query-profile";
import { localEvidenceOf } from "./root-candidate";
import { blendRerankerScores, rerankDirectCap, rerankStep } from "./model-reranker";
import { evidenceScoreOf, selectGraphRoots, type RootCandidate } from "./root-selector";
import type { KeywordRow, KeywordTermTrace, RecallDiagnostics, RecallInternalOptions, RecallMatch, RecallSearchResult, RecallStage, StandingFire, WhySlot, WhyTrace } from "./types";
import { TAG_LIKE_ESCAPE, tagLikePattern } from "../memory/tag-sql";
import { projectFilterSql, projectMemberTags } from "../projects/filter";
import type { ProjectRow } from "../projects/registry";
import { workspaceFilter, queryVectorizeScoped } from "../vectorize/scope";
import { observeRecallEnv } from "./diagnostics";
import { parseSupersededBy, validitySummary } from "./validity-view";
import { chooseEvidenceSlot, type EvidenceSlotCandidate } from "./evidence-rescue";
import { queryRelevantWindow } from "./snippet";
import { FTS_LIVENESS_SQL, ftsEligibleToken, ftsReady, ftsShortToken, isFtsLiveRows, planFtsMatch } from "./fts";
import { levelInLower, rowWithLevels, settleLevels, withMatchLevels } from "./keyword-rows";
import { vectorSortKey } from "../vectorize/ids";
import { isHeld, NOT_HELD_SQL } from "../quarantine/tags";
import { applyOccupancyCap, CAP_LOOKAHEAD, collapseLift, collapseNearDuplicates, liftFor } from "./source-trust";
import { enrichWithAsOf, asOfPredicateSql, asOfPredicateBindings } from "./as-of";
import { getVersionsSince } from "../memory/versions";
import { currentValidityAt, supersededBySql } from "../memory/validity";
import { maybeLogRecall, receiptHash, type RecallLogChannel } from "./log";
import { readStandingCaches } from "../standing/cache";
import { selectStandingFires } from "../standing/fire";

/**
 * The terms whose matches all fit `limit` (the rarest first), and the rest, or null when the window needs no help:
 * a frequency is missing, every term fits, or even the rarest is too common to fit. The df sum over-counts rows that
 * carry several terms, so the fitted group can never truncate. Same greedy as planFtsMatch's bounded plan.
 */
function splitLikeTerms(terms: string[], df: ReadonlyMap<string, number> | null | undefined, limit: number): { rare: string[]; rest: string[] } | null {
  if (!df || !terms.every(t => df.has(t))) return null;
  const dfOf = (t: string) => df.get(t) ?? 0;
  if (terms.reduce((sum, t) => sum + dfOf(t), 0) <= limit) return null;
  const rare: string[] = [];
  let spent = 0;
  for (const t of [...terms].sort((a, b) => dfOf(a) - dfOf(b))) {
    if (spent + dfOf(t) > limit) break;
    spent += dfOf(t);
    rare.push(t);
  }
  return rare.length ? { rare, rest: terms.filter(t => !rare.includes(t)) } : null;
}

async function keywordSearchLike(
  tokens: string[],
  env: Env,
  limit: number,
  bounds: Readonly<TimeBounds> = {},
  identity?: Identity,
  only?: "personal" | "company",
  teamId?: string,
  // Corpus df from distillation. With it, rows carrying the rarest terms are kept whole and recency fills the rest;
  // without it the window is the newest rows matching any term, as before.
  corpus?: Pick<DistilledQuery, "df" | "total">,
  now: number = Date.now(),
  asOf?: number,
): Promise<KeywordRow[]> {
  if (!tokens.length) return [];
  // Capped here rather than at distillation's uncapped exits because this is
  // the only place a token count becomes SQL, and there are two such exits —
  // one of which needs nothing worse than an empty corpus to fire (#276). Query
  // order is the only ordering available on those paths: they are exactly the
  // paths where the frequencies that would rank the terms are missing.
  const terms = tokens.slice(0, KEYWORD_MAX_TOKENS);
  let timeWhere = "";
  const timeBindings: number[] = [];
  if (bounds.after !== undefined) {
    timeWhere += " AND created_at >= ?";
    timeBindings.push(bounds.after);
  }
  if (bounds.before !== undefined) {
    timeWhere += " AND created_at < ?";
    timeBindings.push(bounds.before);
  }
  // Scoped before ORDER BY so LIMIT ranks only readable rows, not readable rows
  // plus strangers' rows truncated by the window.
  const scope = identity ? scopeWhereForRead(identity, { layer: only, teamId }) : null;
  const scopeSql = scope ? ` AND ${scope.clause}` : "";
  // `not` are terms whose rows are excluded (already read whole by an earlier window); `max` is the window's row cap.
  // The rows come back without their text: each carries, for every term, how the note holds it (see keyword-rows.ts).
  const validityBindings = asOf === undefined ? [now] : asOfPredicateBindings(asOf);
  const windowFor = (subset: string[], max: number, not: string[] = []) => {
    const where = subset.map(() => `content LIKE ? ${CONTENT_LIKE_ESCAPE}`).join(" OR ");
    const exclude = not.length ? ` AND NOT (${not.map(() => `content LIKE ? ${CONTENT_LIKE_ESCAPE}`).join(" OR ")})` : "";
    // Keep the alternatives as one predicate whenever an AND filter follows.
    // Without grouping, SQLite applies that filter only to the final LIKE term
    // because AND binds more tightly than OR. Leave the unfiltered SQL unchanged.
    const tokenWhere = subset.length > 1 && (timeWhere || scopeSql || exclude) ? `(${where})` : where;
    // scope-checked: the caller's clause IS applied — scopeSql is built as ` AND ${scope.clause}` above and appended here; the lexer sees only the fragment name
    // validity: current: a superseded or ended row must not take a keyword pool slot from one that is still true (5.5); as-of (5.7 item 2) also lets through a belief the OR's second arm names, confirmed later by as-of.ts's belief batch
    const inner = `SELECT id, created_at, tags, source, lower(content) AS lc FROM entries WHERE ${tokenWhere}${timeWhere}${scopeSql} AND ${asOf === undefined ? "(valid_until IS NULL OR valid_until > ?)" : asOfPredicateSql()}${exclude} AND ${NOT_HELD_SQL} ORDER BY created_at DESC LIMIT ?`;
    const levels = withMatchLevels(inner, ["id", "created_at", "tags", "source"], terms, "created_at DESC");
    return env.DB.prepare(levels.sql)
      .bind(...subset.map(contentLikePattern), ...timeBindings, ...(scope?.bindings ?? []), ...validityBindings, ...not.map(contentLikePattern), max, ...levels.binds);
  };
  const split = splitLikeTerms(terms, corpus?.df, limit);
  if (!split) return ((await windowFor(terms, limit).all()).results ?? []).map(r => rowWithLevels(r as Record<string, unknown>, terms));
  // The window would truncate. A row matching only common words must not push out one matching the rarest: those rows
  // are read whole (they fit the limit), then the newest rows for the remaining terms fill what is left. The rare rows
  // number at most their df sum, so the second window asks for no more than the slots that leaves, and skips the rows
  // the first already holds (they would only take those slots twice).
  const spent = split.rare.reduce((sum, t) => sum + (corpus?.df?.get(t) ?? 0), 0);
  const room = limit - spent;
  const [rare, rest] = room > 0
    ? await env.DB.batch([windowFor(split.rare, limit), windowFor(split.rest, room, split.rare)])
    : [await windowFor(split.rare, limit).all(), { results: [] as unknown[] }];
  const seen = new Set<string>();
  const out: KeywordRow[] = [];
  for (const row of [...(rare.results ?? []), ...(rest.results ?? [])].map(r => rowWithLevels(r as Record<string, unknown>, terms))) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
    if (out.length >= limit) break;
  }
  return out;
}

async function keywordSearchFts(
  matches: string[],
  // matches[0] is the plan's AND tier: newest-first by FTS rowid with no bm25
  // sort, so its LIMIT stops the scan instead of scoring every co-occurring row
  // (see planFtsMatch).
  andTier: boolean,
  // Tokens too short for the index. They cannot retrieve, but they rank: rows
  // carrying them come first, so the word that makes the query specific ("io"
  // in "io scheduler") still decides which of the index's matches survive the
  // LIMIT. Evaluated on rows the MATCH already read, never a scan.
  shortTerms: string[],
  // Every term the query searches with (eligible or short): each row reports how it holds each one.
  terms: string[],
  env: Env,
  limit: number,
  bounds: Readonly<TimeBounds>,
  identity?: Identity,
  only?: "personal" | "company",
  teamId?: string,
  now: number = Date.now(),
  asOf?: number,
): Promise<KeywordRow[][]> {
  let timeWhere = "";
  const timeBindings: number[] = [];
  if (bounds.after !== undefined) { timeWhere += " AND e.created_at >= ?"; timeBindings.push(bounds.after); }
  if (bounds.before !== undefined) { timeWhere += " AND e.created_at < ?"; timeBindings.push(bounds.before); }
  const scope = identity ? scopeWhereForRead(identity, { layer: only, teamId }) : null;
  // workspace_id exists only on entries, not on entries_fts's id/content
  // columns, so the clause below resolves unambiguously though unqualified.
  const scopeSql = scope ? ` AND ${scope.clause}` : "";
  const shortHits = shortTerms.map(() => `(e.content LIKE ? ${CONTENT_LIKE_ESCAPE})`).join(" + ");
  const shortBindings = shortTerms.map(contentLikePattern);
  const validityBindings = asOf === undefined ? [now] : asOfPredicateBindings(asOf);
  // Rows come back without their text, with per-term match levels instead (keyword-rows.ts). `sh` and `rk` carry the ranking
  // (short-token hits, then bm25) so the outer SELECT keeps the order the LIMIT chose.
  // scope-checked: the caller's clause IS applied — scopeSql is built as ` AND ${scope.clause}` above and appended here; the lexer sees only the fragment name, and an allowlist on predicate position cannot see the leading AND inside it. Empty for an identity-less caller (pre-tenancy and unit fixtures), which is the pre-v3 whole-corpus keyword scan
  // validity: current: a superseded or ended row must not take a keyword pool slot from one that is still true (5.5); as-of (5.7 item 2) also lets through a belief the OR's second arm names, confirmed later by as-of.ts's belief batch
  const rankedInner = `SELECT e.id, e.created_at, e.tags, e.source, lower(e.content) AS lc, ${shortHits || "0"} AS sh, bm25(entries_fts) AS rk, entries_fts.rowid AS ord
       FROM entries_fts JOIN entries e ON e.rowid = entries_fts.rowid AND e.id = entries_fts.id
       WHERE entries_fts MATCH ?${timeWhere}${scopeSql} AND ${asOf === undefined ? "(e.valid_until IS NULL OR e.valid_until > ?)" : asOfPredicateSql("e")} AND ${NOT_HELD_SQL}
       ORDER BY sh DESC, rk, ord LIMIT ?`;
  // scope-checked: same clause, same reason as above
  // validity: current: same predicate as rankedInner above (5.5/5.7 item 2)
  const andTierInner = `SELECT e.id, e.created_at, e.tags, e.source, lower(e.content) AS lc, entries_fts.rowid AS ord
       FROM entries_fts JOIN entries e ON e.rowid = entries_fts.rowid AND e.id = entries_fts.id
       WHERE entries_fts MATCH ?${timeWhere}${scopeSql} AND ${asOf === undefined ? "(e.valid_until IS NULL OR e.valid_until > ?)" : asOfPredicateSql("e")} AND ${NOT_HELD_SQL}
       ORDER BY entries_fts.rowid DESC LIMIT ?`;
  const rankedLevels = withMatchLevels(rankedInner, ["id", "created_at", "tags", "source", "sh", "rk", "ord"], terms, "sh DESC, rk, ord", ["id", "created_at", "tags", "source"]);
  const andTierLevels = withMatchLevels(andTierInner, ["id", "created_at", "tags", "source", "ord"], terms, "ord DESC", ["id", "created_at", "tags", "source"]);
  // Join on rowid as well as id: rowids are unique, so a stale duplicate FTS
  // row for one id cannot fill two LIMIT slots, and a drifted row (an FTS id
  // at a rowid whose entries.id differs) maps to nothing instead of a wrong entry.
  //
  // Write-path isolation v2.2 INVARIANT: FTS is live only if entries_fts
  // exists AND all three sync triggers exist. A hot-path repair can drop a
  // trigger without ever touching KV, leaving a table that still answers
  // MATCH queries — successfully, no exception — but has silently stopped
  // syncing. The liveness check rides in the SAME env.DB.batch() as the FTS
  // queries (one subrequest, one extra statement) so that staleness is caught
  // structurally instead of relying on an error that never comes. Throwing
  // when not live reuses keywordSearch's existing catch-and-fall-back-to-LIKE
  // wiring below, rather than adding a second control path.
  const statementFor = (match: string, i: number, max: number) => andTier && i === 0
    ? env.DB.prepare(andTierLevels.sql).bind(match, ...timeBindings, ...(scope?.bindings ?? []), ...validityBindings, max, ...andTierLevels.binds)
    : env.DB.prepare(rankedLevels.sql).bind(...shortBindings, match, ...timeBindings, ...(scope?.bindings ?? []), ...validityBindings, max, ...rankedLevels.binds);
  const [livenessResult, ...firstTier] = await env.DB.batch([
    // scope-exempt: FTS_LIVENESS_SQL reads sqlite_master (schema catalogue),
    // never entries/edges rows — nothing here to scope by workspace.
    env.DB.prepare(FTS_LIVENESS_SQL),
    statementFor(matches[0], 0, limit),
  ]);
  if (!isFtsLiveRows(livenessResult.results as { name: string; sql: string | null }[] | undefined)) {
    throw new Error("entries_fts is not live (missing table, a sync trigger, or a trigger with an unexpected body)");
  }
  const asRows = (results: unknown) => ((results ?? []) as Record<string, unknown>[]).map(r => rowWithLevels(r, terms));
  const tiers = [asRows(firstTier[0].results)];
  // Later tiers only fill what the earlier ones leave under the limit (mergeTiers keeps a row's first tier and stops at
  // the limit), so each asks for that many rows: a tier that could not fit is not read at all.
  for (let i = 1; i < matches.length; i++) {
    const room = limit - new Set(tiers.flat().map(r => r.id)).size;
    if (room <= 0) break;
    // The AND tier came back short of its limit, so it holds every AND match: the OR tier excludes those in the index, or
    // overlap would spend its slots on rows already held and leave other matches unread.
    const match = andTier ? `(${matches[i]}) NOT (${matches[0]})` : matches[i];
    const [next] = await env.DB.batch([statementFor(match, i, room)]);
    tiers.push(asRows(next.results));
  }
  return tiers;
}

// Exported for the router tests (test/integration/keyword-router-bounded.test.ts); recallEntries is the only production caller.
export async function keywordSearch(
  tokens: string[],
  env: Env,
  limit: number,
  bounds: Readonly<TimeBounds> = {},
  identity?: Identity,
  only?: "personal" | "company",
  teamId?: string,
  corpus?: Pick<DistilledQuery, "df" | "total">,
  now: number = Date.now(),
  asOf?: number,
): Promise<{ rows: KeywordRow[]; fts: boolean; route: RecallDiagnostics["ftsRoute"]; idfWindow?: number }> {
  const result = await keywordSearchRows(tokens, env, limit, bounds, identity, only, teamId, corpus, now, asOf);
  // Levels the SQL could not decide (non-ASCII terms, notes with U+212A or U+0130) are settled from the notes' text, for those rows only (keyword-rows.ts).
  await settleLevels(env, result.rows, tokens.slice(0, KEYWORD_MAX_TOKENS));
  return result;
}

async function keywordSearchRows(
  tokens: string[],
  env: Env,
  limit: number,
  bounds: Readonly<TimeBounds> = {},
  identity?: Identity,
  only?: "personal" | "company",
  teamId?: string,
  // The corpus document frequencies distillToRareTerms already computed.
  // Absent (or null) on every path that skipped or lost that scan, in which
  // case the cost estimate below cannot run and routing keeps today's rules.
  corpus?: Pick<DistilledQuery, "df" | "total">,
  now: number = Date.now(),
  asOf?: number,
): Promise<{ rows: KeywordRow[]; fts: boolean; route: RecallDiagnostics["ftsRoute"]; idfWindow?: number }> {
  if (!tokens.length) return { rows: [], fts: false, route: "like-ineligible-token" };
  const terms = tokens.slice(0, KEYWORD_MAX_TOKENS);
  // ftsEligibleToken is the single source of truth for what the index can
  // match. A token that is only too short (T-0074) no longer sends the whole
  // query to the recency-window LIKE scan: the index serves the eligible
  // tokens and the short ones are weighed in fusion over the rows it returns.
  // A query with no eligible token, or one carrying a NUL token, still goes
  // to LIKE, which is the only arm that can match them.
  const eligible = terms.filter(ftsEligibleToken);
  if (eligible.length && terms.every(t => ftsEligibleToken(t) || ftsShortToken(t))) {
    // Cost-aware routing (T-0058, T-0073): when distillation's frequency scan
    // covers every eligible term, its df sum estimates how many rows bm25 would
    // have to score. Past the budget the plan is bounded (planFtsMatch) instead
    // of falling to the newest-500 LIKE window, which cannot see an old memory
    // that matches only on common words. Any term the scan lacks (cap-bound)
    // keeps the full OR, as does every single-word query: the distill shortcut
    // computes no df for one-word inputs.
    const plan = planFtsMatch(eligible, corpus?.df, limit);
    if (!plan) {
      return { rows: await keywordSearchLike(tokens, env, limit, bounds, identity, only, teamId, corpus, now, asOf), fts: false, route: "like-match-budget" };
    }
    if (await ftsReady(env)) {
      try {
        const tiers = await keywordSearchFts(plan.matches, plan.andTier, terms.filter(ftsShortToken), terms, env, limit, bounds, identity, only, teamId, now, asOf);
        const rows = tiers.length === 1 ? tiers[0] : mergeTiers(tiers, limit);
        // A bounded plan that found nothing has not proven the tokens absent:
        // the recency window is the pre-bounded answer, so keep it as the floor.
        if (plan.bounded && !rows.length) {
          return { rows: await keywordSearchLike(tokens, env, limit, bounds, identity, only, teamId, corpus, now, asOf), fts: false, route: "like-match-budget" };
        }
        // Without corpus df, fusion estimates IDF from the fetched rows, whose
        // count is the denominator. LIKE always returned a full recency window
        // there; the index returns only the matches, so a query that used to be
        // LIKE-served because of a short token would weigh its keyword arm a
        // fraction of what it did. Pricing it against the window LIKE would have
        // filled keeps those weights where they were.
        const idfWindow = !corpus?.df && eligible.length < terms.length ? limit : undefined;
        return { rows, fts: true, route: plan.bounded ? "fts-bounded" : "fts", idfWindow };
      } catch (e) {
        console.error("FTS keyword search failed (degrading to LIKE):", e);
        return { rows: await keywordSearchLike(tokens, env, limit, bounds, identity, only, teamId, corpus, now, asOf), fts: false, route: "like-error" };
      }
    }
    return { rows: await keywordSearchLike(tokens, env, limit, bounds, identity, only, teamId, corpus, now, asOf), fts: false, route: "like-not-ready" };
  }
  return { rows: await keywordSearchLike(tokens, env, limit, bounds, identity, only, teamId, corpus, now, asOf), fts: false, route: "like-ineligible-token" };
}

// Tiers arrive in priority order (the AND tier newest-first, the OR tier by
// bm25); a row keeps its first, highest-priority position.
function mergeTiers(tiers: KeywordRow[][], limit: number): KeywordRow[] {
  const seen = new Set<string>();
  const out: KeywordRow[] = [];
  for (const row of tiers.flat()) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
    if (out.length >= limit) break;
  }
  return out;
}

// A keyword row read by the tag path carries its text; one read by the keyword arm carries per-term match levels instead
// (keyword-rows.ts). Either way `termLevel` answers how a note holds a term: 0 not at all, 1 only inside longer words, 2 as a word
// of its own (a token found at a word boundary earns full IDF; found only inside a longer word, "cat" in "concatenate", a fraction).
// Lookarounds rather than \b so identifier-shaped tokens ("#149", "v1.9") keep matching, \b treats their punctuation as the boundary.
// Text is lowercased once per row, not once per view and per term: notes can be tens of KB.
const lowerCache = new WeakMap<object, string>();
const lowerContent = (row: { content?: string }): string => {
  let lc = lowerCache.get(row);
  if (lc === undefined) lowerCache.set(row, lc = (row.content ?? "").toLowerCase());
  return lc;
};
function termLevel(row: KeywordRow, term: string): 0 | 1 | 2 {
  const known = row.hits?.get(term);
  if (known !== undefined) return known;
  return levelInLower(lowerContent(row), term.toLowerCase());
}


export function fuseDenseAndKeyword(
  denseMatches: VectorizeMatch[],
  keywordRows: KeywordRow[],
  tokens: string[],
  allowKeywordOnly: boolean,
  corpus: Pick<DistilledQuery, "df" | "total">,
  substringWeight: number,
  keywordPreRanked = false,
  idfWindow = 0,
  // Explain only: filled with each matched row's per-term level and idf, computed here already.
  keywordTrace?: Map<string, KeywordTermTrace[]>,
): VectorizeMatch[] {
  const denseByParent = new Map<string, VectorizeMatch>();
  for (const m of [...denseMatches].sort((a, b) => b.score - a.score)) {
    const pid = ((m.metadata as any)?.parentId ?? m.id) as string;
    if (!denseByParent.has(pid)) denseByParent.set(pid, m);
  }
  const denseRanked = [...denseByParent.keys()];

  // IDF from the corpus-wide frequencies distillToRareTerms already computed,
  // when they cover every token; otherwise the old estimate from the fetched
  // rows. All-or-nothing rather than per-token, because the two denominators
  // (corpus size vs fetch-window size) are different scales — mixing them in
  // one weight sum would let the source of a token's IDF, not its rarity,
  // decide the ranking.
  let idf: (t: string) => number;
  if (corpus.df && corpus.total && tokens.every(t => corpus.df!.has(t))) {
    const { df, total } = corpus;
    idf = t => Math.log(1 + total / ((df.get(t) ?? 0) + 1));
  } else {
    const kwN = Math.max(keywordRows.length, idfWindow) || 1;
    const kwDf = new Map(tokens.map(t => [t, keywordRows.reduce((n, r) => n + (termLevel(r, t) > 0 ? 1 : 0), 0)]));
    idf = t => Math.log(1 + kwN / ((kwDf.get(t) ?? 0) + 1));
  }

  const tokenWeight = (row: KeywordRow, t: string) => {
    const level = termLevel(row, t);
    return level === 0 ? 0 : level === 2 ? idf(t) : idf(t) * substringWeight;
  };

  const keywordScored = keywordRows
    .map(row => ({ row, weight: tokens.reduce((s, t) => s + tokenWeight(row, t), 0) }))
    .filter(x => x.weight > 0 && (allowKeywordOnly || denseByParent.has(x.row.id)));
  // Combined review of Tasks 4-6 (FIX 3): the JS boundary/coverage weight is
  // the PRIMARY sort key in both paths. In the pre-ranked (FTS) path the
  // sort is weight-only and stable, so bm25's order survives WITHIN an
  // equal-weight tier — replacing the old recency tiebreak, which ranked a
  // long exact multi-token match behind every one-token note. The JS weight
  // still rides along as the RRF contribution weight — boundary and
  // coverage quality, which trigram bm25 cannot see.
  const keywordRanked = keywordPreRanked
    ? keywordScored.sort((a, b) => b.weight - a.weight)
    : keywordScored.sort((a, b) => b.weight - a.weight || b.row.created_at - a.row.created_at || (a.row.id < b.row.id ? -1 : 1));

  if (keywordTrace) {
    for (const { row } of keywordRanked) {
      const terms: KeywordTermTrace[] = [];
      for (const t of tokens) {
        const level = termLevel(row, t);
        if (level !== 0) terms.push({ term: t, level, idf: idf(t) });
      }
      keywordTrace.set(row.id, terms);
    }
  }

  const fused = rrfFuse(denseRanked, keywordRanked.map(x => ({ id: x.row.id, weight: x.weight })));
  const keywordRowById = new Map(keywordRows.map(r => [r.id, r]));

  const out: VectorizeMatch[] = [];
  for (const [pid, score] of fused) {
    const dm = denseByParent.get(pid);
    if (dm) {
      out.push({ id: dm.id, score, metadata: dm.metadata, values: dm.values });
    } else {
      const r = keywordRowById.get(pid)!;
      out.push({ id: pid, score, metadata: { parentId: pid, created_at: r.created_at, tags: JSON.parse(r.tags ?? "[]"), content: r.content ?? "", source: r.source } });
    }
  }
  return out;
}

export async function recallEntries(
  params: { query: string; topK: number; tag?: string; after?: number; before?: number; kind?: MemoryKind; hops?: number; synthesize?: boolean; project?: readonly ProjectRow[]; explain?: boolean; channel?: RecallLogChannel },
  env: Env,
  ctx: ExecutionContext,
  // Resolved once at request entry by the route/MCP caller and threaded down.
  // Optional so this stays callable without a config in tests and any future
  // internal caller; the fallback costs one KV read.
  config?: Readonly<Config>,
  internal: RecallInternalOptions = {},
): Promise<RecallSearchResult> {
  const totalStartedAt = performance.now();
  let stageStartedAt = totalStartedAt;
  const markStage = (stage: RecallStage) => {
    if (internal.diagnostics) {
      internal.diagnostics.stageMs ??= {};
      internal.diagnostics.stageMs[stage] = performance.now() - stageStartedAt;
    }
    stageStartedAt = performance.now();
  };
  if (internal.diagnostics) env = observeRecallEnv(env, internal.diagnostics);
  const cfg = config ?? await resolveConfig(env);
  const { query, topK } = params;
  const synthesize = params.synthesize ?? true;
  // Off: nothing below records or attaches a trace, so results are what they were before explain existed.
  const explain = params.explain === true;
  let { tag, after, before, kind } = params;
  // A project narrows exactly like a tag: candidates come from the members first (the tag
  // or any alias), and the same OR group is re-applied at hydration and in the JS re-check.
  const projectFilter = params.project?.length ? projectFilterSql(params.project) : null;
  const projectTags = projectMemberTags(params.project ?? []);
  const memberFirst = Boolean(tag) || projectFilter !== null;
  // Off unless NOTICE_COLLAPSE is on, and off for this one call when the query
  // or tag names its own source (a source word, a mirror-written tag, or an
  // enumerating query): a deliberate "show all my emails" must not be thinned (4.4).
  const collapseActive = cfg.NOTICE_COLLAPSE === "on" && !collapseLift(query, tag);
  // Off at share 1.0, and off for this one call when the query or tag names
  // its own source. A `project` filter never lifts it (P3, Q-C): every
  // session-start hook passes project on every recall, so a lift there would
  // switch the defence off exactly where it runs most.
  const capActive = cfg.MIRROR_MAX_SHARE < 1.0 && !liftFor(query, tag);
  const lookaheadActive = collapseActive || capActive;
  const hops = Math.max(0, Math.min(cfg.GRAPH_MAX_HOPS, params.hops ?? cfg.DEFAULT_HOPS));
  const now = Date.now();
  let semanticUnavailable = false;
  // One clause, computed once: every entries read below ANDs it in when an
  // Identity rides along, and appends nothing — byte for byte — when one does
  // not. workspaceFilter and teamId narrow the same clause further.
  const readScope = internal.identity
    ? { layer: internal.workspaceFilter, teamId: internal.teamId }
    : undefined;
  const scope = readScope ? scopeWhereForRead(internal.identity!, readScope) : null;
  const identity = internal.identity;
  const requestedArms = internal.variant?.arms;
  if (requestedArms !== undefined && requestedArms !== "both" && requestedArms !== "dense-only" && requestedArms !== "keyword-only") {
    throw new Error(`Unknown recall variant arms: ${String(requestedArms)}`);
  }
  const arms = memberFirst ? "both" : requestedArms ?? "both";
  // As-of (spec 14 5.7 item 1): treated exactly like an explicit after/before, so phrase parsing is skipped.
  const asOf = internal.asOf;

  // Standing (spec 15 2.8): started here so its KV read overlaps distillation's D1 scan. An as-of
  // recall answers what was true then, not what applies now, so it never fires standing.
  const standingWorkspaceIds = identity ? readScopeWorkspaces(identity, readScope) : [""];
  const standingCachesPromise = asOf === undefined
    ? readStandingCaches(env, ctx, cfg, standingWorkspaceIds, now)
    : Promise.resolve([]);

  let semanticQuery = query;
  if (after === undefined && before === undefined && asOf === undefined) {
    const parsed = parseTimePhrase(query, now, cfg.TIMEZONE);
    after = parsed.after;
    before = parsed.before;
    semanticQuery = parsed.cleanQuery;
  }
  const bounds = { after, before };
  const distilled = await distillToRareTerms(semanticQuery, env, cfg, bounds, identity, internal.workspaceFilter, internal.teamId);
  const profile = buildQueryProfile(semanticQuery, distilled);
  const embeddingQueryMode = internal.embeddingQueryMode ?? DEFAULT_EMBEDDING_QUERY_MODE;
  const embedQuery = embeddingInput(profile, embeddingQueryMode);
  const lexicalQuery = profile.lexicalQuery;
  if (internal.diagnostics) {
    internal.diagnostics.embeddingMode = embeddingQueryMode;
    // #326 visibility: an empty keywordIds used to be indistinguishable from
    // "the lexical arm never ran".
    internal.diagnostics.retrievalTokenCount = profile.retrievalTokens.length;
    internal.diagnostics.lexicalArmSkipped = profile.retrievalTokens.length === 0;
    internal.diagnostics.corpusIdfUsed = !!distilled.df && !!distilled.total
      && profile.lexicalTokens.every(t => distilled.df!.has(t));
    internal.diagnostics.distillSource = distilled.distillSource;
  }
  markStage("setup");

  const tokens = profile.lexicalTokens;
  const standingCaches = await standingCachesPromise;
  const standingHasItems = arms !== "keyword-only" && standingCaches.some(c => c.items.length > 0);
  // One embed call with two texts when standing needs its own (the query text recall embeds
  // differs from the plain semantic text standing scores against), one text otherwise: never an
  // extra AI call over today's single embedding request (spec 15 2.8 step 2).
  const needsStandingEmbed = standingHasItems && profile.semanticQuery !== embedQuery;
  const embedStep: Promise<{ values: number[]; standingVector?: number[] }> = arms === "keyword-only"
    ? Promise.resolve({ values: [] })
    : needsStandingEmbed
      ? embedMany([embedQuery, profile.semanticQuery], env, cfg).then(([a, b]) => ({ values: a, standingVector: b }))
      : embed(embedQuery, env, cfg).then(v => ({ values: v, standingVector: standingHasItems ? v : undefined }));
  const [{ values, standingVector }, { tags: queryTags, typed: typedHashtags }] = await Promise.all([
    embedStep,
    inferQueryTagSignals(lexicalQuery, env, ctx, identity),
  ]);
  markStage("querySignals");

  // Pure candidate selection (spec 15 2.7): cheap, so computed unconditionally once a vector
  // exists. Whether it is actually used to fire is gated at each hydration site below by the
  // recall's own semanticUnavailable, which is not yet known this early in every arm.
  const standingProject = params.project?.length
    ? { slug: params.project[0].id, aliases: params.project.flatMap(p => p.aliases) }
    : undefined;
  const standingCandidates = standingVector
    ? selectStandingFires(standingVector, standingCaches, { threshold: cfg.STANDING_THRESHOLD, maxFires: STANDING_MAX_FIRES, project: standingProject })
    : [];

  /** Hydrated fresh from D1 (never from KV), so a stopped/forgotten/deprecated/moved/held row can never render (spec 15 2.9/2.10). */
  async function standingFiresFrom(rows: Record<string, any>[]): Promise<StandingFire[]> {
    if (!rows.length) return [];
    const scoreById = new Map(standingCandidates.map(c => [c.id, c.score]));
    const actorIds = [...new Set(rows.map(r => r.actor_id as string).filter(id => id && id !== identity?.userId))];
    const labelMap = actorIds.length ? await lookupActorLabels(env, actorIds) : new Map<string, string>();
    return rows
      .map(r => {
        const tags = JSON.parse(r.tags ?? "[]") as string[];
        const projectTag = tags.find(t => t.startsWith("project:"));
        return {
          id: r.id as string,
          content: r.content as string,
          createdAt: r.created_at as number,
          workspace: layerOf(identity, r.workspace_id),
          actorName: r.actor_id && r.actor_id !== identity?.userId
            ? resolveActorLabel(r.actor_id as string, labelMap, { viewerId: identity?.userId })
            : undefined,
          project: projectTag ? projectTag.slice("project:".length) : null,
          score: scoreById.get(r.id as string) ?? 0,
          ...(explain ? { why: `standing: similarity ${(scoreById.get(r.id as string) ?? 0).toFixed(2)} >= ${cfg.STANDING_THRESHOLD.toFixed(2)}` } : {}),
        } satisfies StandingFire;
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, STANDING_MAX_FIRES);
  }

  /** The standalone arm (spec 15 2.8 step 5): one extra statement, run only when there is a candidate to hydrate. */
  async function fetchStandingFires(): Promise<StandingFire[]> {
    if (semanticUnavailable || !standingCandidates.length) return [];
    const placeholders = standingCandidates.map(() => "?").join(", ");
    const standingScopeSql = scope ? ` AND ${scopeWhereForIdRead(scope).clause}` : "";
    // validity: current: currentValidityAt re-checks what the cache build already filtered, because the cache can be up to 24h stale (spec 15 2.4/2.6)
    const { results } = await env.DB.prepare(
      `SELECT id, content, tags, created_at, workspace_id, actor_id FROM entries
        WHERE id IN (${placeholders}) AND tags LIKE '%"standing:active"%'
          AND tags NOT LIKE '%"status:deprecated"%' AND ${NOT_HELD_SQL} AND ${currentValidityAt("", "?")}${standingScopeSql}`
    ).bind(...standingCandidates.map(c => c.id), now, ...(scope?.bindings ?? [])).all() as { results: Record<string, any>[] };
    return standingFiresFrom(results);
  }

  /** No hydration will run on this path: the standing arm, if any candidate survives, is the only extra statement (spec 15 2.8 step 5). */
  async function noResultsWithStanding(): Promise<RecallSearchResult> {
    const standing = await fetchStandingFires();
    // No recall_log row is written on this path (maybeLogRecall never runs here), so the
    // receipt is always the hash, whatever RECALL_LOG is set to (Part C, 05-proof.md).
    return { matches: [], insight: "", semanticUnavailable, receipt: receiptHash(query, now), ...(standing.length ? { standing } : {}) };
  }

  let keywordRows: KeywordRow[] = [];
  let keywordIdfWindow = 0;
  let ftsServedKeywords = false; // memberFirst never sets this: tag rows are not bm25-ordered
  let results: { matches: VectorizeMatch[] };
  // Deeper dense results, fetched only when the diversified list is shorter than topK (see the fill below).
  let denseFill: (() => Promise<VectorizeMatch[]>) | undefined;
  if (memberFirst) {
    // Tag/project recalls never run keywordSearch (tag rows are not bm25-
    // ordered), so name the route here: ftsRoute is set on every recall path.
    // Initialized before any early return below (FIX 2, final review), so a
    // "no member rows at all" return leaves diagnostics in the same shape
    // every other path does, instead of undefined.
    if (internal.diagnostics) {
      internal.diagnostics.ftsRoute = "like-member-first";
      internal.diagnostics.ftsUsed = false;
      internal.diagnostics.keywordIds = [];
    }
    // Escaped: a tag is user data and LIKE reads _ and % as wildcards. This is a read, so
    // the failure is over-broad results rather than the permanent rollup the same bug
    // caused in compressTag — but `?tag=%` silently defeats the filter entirely and
    // returns the whole brain, which is not a recoverable-looking answer either.
    const tagScopeSql = scope ? ` AND ${scope.clause}` : "";
    const memberConds: string[] = [];
    const memberBindings: string[] = [];
    if (tag) { memberConds.push(`tags LIKE ? ${TAG_LIKE_ESCAPE}`); memberBindings.push(tagLikePattern(tag)); }
    if (projectFilter) { memberConds.push(projectFilter.clause); memberBindings.push(...projectFilter.bindings); }
    // validity: current: these ids feed the same final hydration below, whose d1Filters is the authoritative current-only predicate (5.5); no separate pool-slot argument applies to a tag/project scan
    // scope-checked: the caller's clause IS applied — tagScopeSql is built as ` AND ${scope.clause}` above and appended here; the lexer sees only the fragment name, and an allowlist on predicate position cannot see the leading AND inside it. Empty for an identity-less caller (pre-tenancy and unit fixtures), which is the pre-v3 whole-corpus tag scan
    const { results: tagRows } = await env.DB.prepare(
      `SELECT id, vector_ids, content, tags, source, created_at FROM entries WHERE ${memberConds.join(" AND ")}${tagScopeSql} AND ${NOT_HELD_SQL}`
    ).bind(...memberBindings, ...(scope?.bindings ?? [])).all();
    if (!tagRows.length) return await noResultsWithStanding();
    keywordRows = tagRows as unknown as KeywordRow[];

    const vectorIds = [...new Set(
      (tagRows as any[]).flatMap(r => JSON.parse((r.vector_ids as string) ?? "[]") as string[])
    )];

    const vectors: VectorizeVector[] = [];
    if (!vectorIds.length) {
      // No member row carries a vector yet. Mirror the non-memberFirst
      // path's Vectorize-unavailable degrade (FIX 2, final review): continue
      // with empty dense results and allow keyword-only fusion below,
      // instead of dropping an exact keyword match that simply has no
      // embedding.
      semanticUnavailable = true;
    } else {
      try {
        for (let i = 0; i < vectorIds.length; i += VECTORIZE_GET_BY_IDS_BATCH) {
          vectors.push(...await env.VECTORIZE.getByIds(vectorIds.slice(i, i + VECTORIZE_GET_BY_IDS_BATCH)));
        }
      } catch (e) {
        console.error("Vectorize getByIds failed (degrading to keyword-only):", e);
        semanticUnavailable = true;
      }
    }

    results = {
      matches: vectors.map(v => ({
        id: v.id,
        score: cosineSim(values, v.values as number[]),
        metadata: v.metadata,
        values: v.values as number[],
      })) as VectorizeMatch[],
    };
  } else {
    // A fixed pool, so a larger topK only extends the list and never reorders its head.
    const vectorizeTopK = RECALL_POOL_SIZE;
    // Scoped when an Identity is in play: the workspace filter keeps foreign
    // candidates out of the result slots. queryVectorizeScoped retries
    // unfiltered if Vectorize rejects the filter; hydration below is scoped at
    // the SQL layer either way, so correctness never rides on this.
    const wsFilter = identity ? workspaceFilter(identity, internal.workspaceFilter, internal.teamId)?.filter : undefined;
    // env-free code (src/vectorize/scope.ts) cannot reach KV itself, so the
    // caller hands it this callback. It fires at most once per isolate — see
    // queryVectorizeScoped's own transition guard — so it cannot move
    // recall-free-tier-budget, which never rejects a filter.
    const onDegrade = () => ctx.waitUntil(
      env.OAUTH_KV.put(VECTORIZE_WORKSPACE_FILTER_UNSUPPORTED_KV_KEY, String(Date.now()))
        .catch((e: unknown) => console.error("Vectorize filter-degradation marker write failed (non-fatal):", e)),
    );
    const denseAt = async (k: number): Promise<{ matches: VectorizeMatch[] }> => {
      if (wsFilter) {
        const { matches } = await queryVectorizeScoped<VectorizeMatch>(
          env.VECTORIZE, values, { topK: k, filter: wsFilter, onDegrade },
        );
        return { matches };
      }
      return await env.VECTORIZE.query(values, { topK: k, returnMetadata: "all", returnValues: true });
    };
    const denseQuery = async (): Promise<{ matches: VectorizeMatch[] }> => {
      if (arms === "keyword-only") return { matches: [] as VectorizeMatch[] };
      try {
        return await denseAt(vectorizeTopK);
      } catch (e) {
        console.error("Vectorize query failed (degrading to keyword-only):", e);
        semanticUnavailable = true;
        return { matches: [] as VectorizeMatch[] };
      }
    };
    const [denseResults, kw] = await Promise.all([
      denseQuery(),
      arms === "dense-only"
        ? Promise.resolve({ rows: [] as KeywordRow[], fts: false, route: "skipped-by-variant" as const, idfWindow: undefined })
        : keywordSearch(profile.retrievalTokens, env, cfg.KEYWORD_CANDIDATE_LIMIT, bounds, identity, internal.workspaceFilter, internal.teamId, distilled, now, asOf),
    ]);
    results = denseResults;
    keywordRows = kw.rows;
    ftsServedKeywords = kw.fts;
    keywordIdfWindow = kw.idfWindow ?? 0;
    if (internal.diagnostics) internal.diagnostics.ftsRoute = kw.route;

    // Governed by its own threshold, not the write-path duplicate flag: the two
    // shared a constant until #245, so retuning duplicate detection silently
    // retuned recall widening.
    if (!semanticUnavailable && results.matches.length && results.matches[0].score < cfg.RECALL_WIDEN_THRESHOLD) {
      try {
        results = await denseAt(RECALL_DEEP_POOL_SIZE);
      } catch (e) {
        console.error("Vectorize widen-query failed (non-fatal, keeping narrow results):", e);
      }
    }
    // A full pool means the index has more to give. Already widened: the deep list is in hand.
    if (!semanticUnavailable && results.matches.length >= vectorizeTopK) {
      const have = results.matches.length > vectorizeTopK ? results.matches : undefined;
      denseFill = async () => have ?? (await denseAt(RECALL_DEEP_POOL_SIZE)).matches;
    }
  }

  if (internal.diagnostics) {
    internal.diagnostics.denseIds = [...new Set(results.matches.map(m => ((m.metadata as any)?.parentId ?? m.id) as string))];
    internal.diagnostics.keywordIds = [...new Set(keywordRows.map(row => row.id))];
    internal.diagnostics.ftsUsed = ftsServedKeywords;
  }
  markStage("candidateGeneration");

  const semanticRankByParent = new Map<string, number>();
  [...results.matches]
    .sort((a, b) => b.score - a.score || vectorSortKey(a.id).localeCompare(vectorSortKey(b.id)))
    .forEach(match => {
      const parentId = ((match.metadata as any)?.parentId ?? match.id) as string;
      if (!semanticRankByParent.has(parentId)) semanticRankByParent.set(parentId, semanticRankByParent.size + 1);
    });

  const keywordPreRanked = internal.keywordPreRankedOverride ?? ftsServedKeywords;
  // A one-word query skips distillation's frequency scan, and fusion then prices each word against the rows it fetched: a word
  // held only by its own matches then weighs about the same whether it is a name or "the". When the fetch holds every match,
  // the rows holding a word are its df, so weigh it against the corpus size (one entry_counts read) like any counted word.
  let corpus: Pick<DistilledQuery, "df" | "total"> = distilled;
  if (!distilled.df && keywordRows.length && keywordRows.length < cfg.KEYWORD_CANDIDATE_LIMIT) {
    const total = await scopedEntryTotal(env, scope);
    if (total) {
      const df = new Map([...profile.retrievalTokens, ...tokens].map(t => [t, keywordRows.filter(r => termLevel(r, t) > 0).length] as const));
      corpus = { df, total };
    }
  }
  const rootKeywordTrace = explain ? new Map<string, KeywordTermTrace[]>() : undefined;
  const lexicalKeywordTrace = explain ? new Map<string, KeywordTermTrace[]>() : undefined;
  const rootFusedMatches = fuseDenseAndKeyword(results.matches as VectorizeMatch[], keywordRows, profile.retrievalTokens, !memberFirst || semanticUnavailable, corpus, cfg.SUBSTRING_MATCH_WEIGHT, keywordPreRanked, keywordIdfWindow, rootKeywordTrace);
  const lexicalFusedMatches = fuseDenseAndKeyword(results.matches as VectorizeMatch[], keywordRows, tokens, !memberFirst || semanticUnavailable, corpus, cfg.SUBSTRING_MATCH_WEIGHT, keywordPreRanked, keywordIdfWindow, lexicalKeywordTrace);
  const fusedMatches = lexicalFusedMatches.length ? lexicalFusedMatches : rootFusedMatches;
  const keywordTrace = lexicalFusedMatches.length ? lexicalKeywordTrace : rootKeywordTrace;
  if (!rootFusedMatches.length && !fusedMatches.length) return await noResultsWithStanding();

  const candidateIds = [...new Set([...fusedMatches, ...rootFusedMatches].map(m => (m.metadata as any)?.parentId ?? m.id))] as string[];
  internal.diagnostics && (internal.diagnostics.fusedIds = [...new Set(rootFusedMatches.map(m => (m.metadata as any)?.parentId ?? m.id))] as string[]);
  type CandidateSignalRow = { id: string; content?: string; source?: string; created_at?: number; last_updated?: number; recall_count: number; importance_score: number; contradiction_wins: number; contradiction_losses: number; tags: string; valid_until?: number | null };
  const rcRows: CandidateSignalRow[] = [];
  // valid_until rides along so the evidence-slot re-check below (which reads
  // this row when a candidate never reached d1Map) can still enforce current
  // validity, not just deprecated status.
  const candidateSignalProjection = hops > 0
    ? `id, content, source, created_at, COALESCE(updated_at, created_at) AS last_updated, recall_count, importance_score, contradiction_wins, contradiction_losses, tags, workspace_id, actor_id, valid_until`
    : "id, source, recall_count, importance_score, contradiction_wins, contradiction_losses, tags, workspace_id, actor_id, valid_until";
  // Scoped too: this is the leak-catcher for unscoped Vectorize hits — until
  // namespaces land (P3) the dense arm can surface a stranger's id, and the
  // scope clause here is what stops that id from hydrating into signals. The
  // scope's two bindings count toward D1's bound-parameter ceiling exactly as
  // the ids do, so the batch shrinks by them rather than overrunning.
  const rcScopeSql = scope ? ` AND ${scopeWhereForIdRead(scope).clause}` : "";
  const rcBatchSize = D1_MAX_BOUND_PARAMS - (scope?.bindings.length ?? 0);
  for (let i = 0; i < candidateIds.length; i += rcBatchSize) {
    const batch = candidateIds.slice(i, i + rcBatchSize);
    const rcPlaceholders = batch.map(() => "?").join(", ");
    // validity: current: valid_until rides in candidateSignalProjection; the evidence-slot JS re-check below is this read's only current-only enforcement (5.5)
    // scope-checked: rcScopeSql applies the caller's clause through scopeWhereForIdRead above; the lexer cannot see the leading AND inside that JS fragment. Empty only for an identity-less caller
    const { results: rows } = await env.DB.prepare(
      `SELECT ${candidateSignalProjection} FROM entries WHERE id IN (${rcPlaceholders})${rcScopeSql}`
    ).bind(...batch, ...(scope?.bindings ?? [])).all() as { results: CandidateSignalRow[] };
    rcRows.push(...rows);
  }
  const recallCounts = new Map(rcRows.map(r => [r.id, r.recall_count ?? 0]));
  const importanceScores = new Map(rcRows.map(r => [r.id, r.importance_score ?? 0]));
  const contradictionWins = new Map(rcRows.map(r => [r.id, r.contradiction_wins ?? 0]));
  const contradictionLosses = new Map(rcRows.map(r => [r.id, r.contradiction_losses ?? 0]));
  const d1Tags = new Map(rcRows.map(r => [r.id, JSON.parse(r.tags ?? "[]") as string[]]));
  const d1Sources = new Map(rcRows.filter(r => r.source !== undefined).map(r => [r.id, r.source as string]));
  // Held rows: dropped here, before rerank, rather than only at hydration. A
  // held row briefly still carrying vectors (the race window between its hold
  // commit and its vector delete) would otherwise take a dense or keyword
  // slot and rank before the model ever runs (5.3).
  const notHeld = (list: VectorizeMatch[]) => list.filter(m => {
    const tags = d1Tags.get(((m.metadata as any)?.parentId ?? m.id) as string);
    return !tags || !isHeld(tags);
  });
  const fusedForRerank = notHeld(fusedMatches);
  const rootFusedForRerank = notHeld(rootFusedMatches);

  // The traced variant is for explain only: off, recall runs the plain reranker it always ran.
  // intent (5.8/B6): stale_penalty applies only under "current" — profile.intent is the same
  // classification authorityAlignment already reads above, not a second guess.
  const directOptions = { d1Sources, intent: profile.intent, typedHashtags };
  const directTraced = explain ? rerankWithTimeDecayTraced(fusedForRerank, recallCounts, importanceScores, queryTags, contradictionWins, contradictionLosses, d1Tags, cfg, directOptions) : undefined;
  let directReranked = directTraced ? directTraced.map(t => t.match) : rerankWithTimeDecay(fusedForRerank, recallCounts, importanceScores, queryTags, contradictionWins, contradictionLosses, d1Tags, cfg, directOptions);
  // The root view is computed here, beside the direct one, so a single model batch can cover both.
  const rootOptions = { useRecallFrequency: false, d1Sources, intent: profile.intent, typedHashtags };
  const rootTraced = explain && hops > 0 ? rerankWithTimeDecayTraced(rootFusedForRerank, recallCounts, importanceScores, queryTags, contradictionWins, contradictionLosses, d1Tags, cfg, rootOptions) : [];
  let rootReranked = rootTraced.length ? rootTraced.map(t => t.match)
    : hops > 0 ? rerankWithTimeDecay(rootFusedForRerank, recallCounts, importanceScores, queryTags, contradictionWins, contradictionLosses, d1Tags, cfg, rootOptions) : [];
  const rerankMode: RerankMode = internal.variant?.rerank === true ? "on" : internal.variant?.rerank === false ? "off" : isRerankMode(cfg.RERANK_MODE) ? cfg.RERANK_MODE : "off";
  // Only parents the scoped D1 read returned may reach the model: a foreign Vectorize hit has no row here.
  const scopedParents = new Set(rcRows.map(r => r.id));
  const inScope = (m: VectorizeMatch) => scopedParents.has(((m.metadata as any)?.parentId ?? m.id) as string);
  const parentOfMatch = (m: VectorizeMatch) => ((m.metadata as any)?.parentId ?? m.id) as string;
  // Explain shows only what the caller's own rows justify: a foreign vector D1 dropped must leave no trace in any rank.
  const scopedOrder = (list: VectorizeMatch[]) => {
    const order = new Map<string, number>();
    for (const m of list) if (inScope(m) && !order.has(parentOfMatch(m))) order.set(parentOfMatch(m), order.size);
    return order;
  };
  const displayedDenseRank = new Map<string, number>();
  if (explain) {
    [...results.matches].sort((a, b) => b.score - a.score || vectorSortKey(a.id).localeCompare(vectorSortKey(b.id))).forEach(match => {
      const id = parentOfMatch(match as VectorizeMatch);
      if (scopedParents.has(id) && !displayedDenseRank.has(id)) displayedDenseRank.set(id, displayedDenseRank.size + 1);
    });
  }
  const beforeBlend = explain ? { direct: scopedOrder(directReranked), root: scopedOrder(rootReranked) } : undefined;
  // Keyword evidence: rows the keyword arm returned that hold every distilled query term, in fused order. Scoped like
  // everything else here (inScope), and used only to choose ids: the model reads D1 text.
  const fusedOrder = new Map<string, number>();
  directReranked.forEach((m, i) => { const id = parentOfMatch(m); if (!fusedOrder.has(id)) fusedOrder.set(id, i); });
  const keywordEvidence = async (): Promise<string[]> => {
    if (!tokens.length) return [];
    const holding = keywordRows.filter(r => scopedParents.has(r.id) && tokens.every(t => termLevel(r, t) > 0));
    // Several terms were already through distillation's saturation filter. One term has no df there, so a common word
    // ("budget") must not count as evidence: apply the same rule (df over the corpus <= QUERY_SATURATION_FRACTION) with
    // the keyword rows holding the term as its df and one entry_counts read for the corpus size. Unknown = not evidence.
    if (tokens.length === 1 && !distilled.df) {
      const outsideHead = holding.some(r => (fusedOrder.get(r.id) ?? Infinity) >= rerankDirectCap(internal.variant?.rerankTuning?.maxCandidates));
      if (!outsideHead) return [];
      const total = await scopedEntryTotal(env, scope);
      if (total === null || total <= 0) { if (internal.diagnostics) internal.diagnostics.rerankEvidence = "suppressed-no-total"; return []; }
      if (holding.length >= cfg.KEYWORD_CANDIDATE_LIMIT || holding.length / total > QUERY_SATURATION_FRACTION) { if (internal.diagnostics) internal.diagnostics.rerankEvidence = "suppressed-saturated"; return []; }
    }
    return holding.map(r => r.id).sort((a, b) => (fusedOrder.get(a) ?? Infinity) - (fusedOrder.get(b) ?? Infinity));
  };
  const rerank = await rerankStep({
    mode: rerankMode, forced: internal.variant?.rerank === true, tuning: internal.variant?.rerankTuning, keywordEvidence, env, ctx, query: semanticQuery,
    queryTokens: profile.evidenceTokens, evidenceTokens: profile.evidenceTokens, direct: directReranked.filter(inScope), root: rootReranked.filter(inScope),
    loadContent: async ids => {
      const known = new Map(rcRows.filter(r => r.content !== undefined).map(r => [r.id, r.content as string]));
      // Codex review class E (T-0089.4.2): defense-in-depth, not the only guard — every id here
      // already passed notHeld() upstream (it entered directReranked/rootReranked through it), but
      // this reuses d1Tags (no extra read: rcRows already carries it) to keep loadContent's own
      // fallback fetch from ever becoming the one path that forgot to check, whatever feeds `ids`
      // in the future.
      const need = ids.filter(id => !known.has(id) && scopedParents.has(id) && !isHeld(d1Tags.get(id) ?? []));
      if (need.length) {
        // validity: current: every id here already passed the current-only filters above (d1Map or the evidence-slot re-check); this is a content-only re-fetch, not a new candidate source
        // scope-exempt: by-id: every id here came from rcRows, the scoped candidate-signal read above (inScope filters to it). The scope clause is left out on purpose: with it SQLite plans a scan of the caller's whole workspace instead of <=30 primary-key lookups, which costs rows_read in proportion to the brain's size on every recall
        const { results } = await env.DB.prepare(
          `SELECT id, content FROM entries WHERE id IN (${need.map(() => "?").join(", ")})`
        ).bind(...need).all() as { results: { id: string; content: string }[] };
        for (const r of results) known.set(r.id, r.content);
      }
      return known;
    },
  });
  if (internal.diagnostics) {
    internal.diagnostics.rerankRoute = rerank.route;
    if (rerank.ms !== undefined) internal.diagnostics.rerankMs = rerank.ms;
  }
  // Linked-evidence scoring is calibrated on heuristic root scores; a reranker blend rescales them (best x2, worst x0.25),
  // which would move which linked memories qualify even when the model agrees with the heuristic order. Keep the
  // pre-blend scores for it; the blend still decides the ORDER of the direct picks and of root selection.
  const heuristicRootScore = new Map<string, number>();
  for (const m of rootReranked) if (!heuristicRootScore.has(parentOfMatch(m))) heuristicRootScore.set(parentOfMatch(m), m.score);
  if (rerank.percentiles) {
    directReranked = blendRerankerScores(directReranked, rerank.percentiles, internal.variant?.rerankTuning?.weight, internal.variant?.rerankTuning?.floor, new Set(rerank.evidence ?? []));
    rootReranked = blendRerankerScores(rootReranked, rerank.percentiles, internal.variant?.rerankTuning?.weight, internal.variant?.rerankTuning?.floor, new Set(rerank.evidence ?? []));
  }
  const rerankMove = new Map<string, "up" | "down">();
  if (beforeBlend) {
    for (const [before, after] of [[beforeBlend.root, scopedOrder(rootReranked)], [beforeBlend.direct, scopedOrder(directReranked)]] as const) {
      for (const [id, pos] of after) {
        const was = before.get(id);
        if (was !== undefined && was !== pos) rerankMove.set(id, pos < was ? "up" : "down");
        else if (was !== undefined) rerankMove.delete(id);
      }
    }
  }
  internal.diagnostics && (internal.diagnostics.candidateIds = directReranked.map(m => ((m.metadata as any)?.parentId ?? m.id) as string));

  const seen = new Set<string>();
  const dedupedAll = directReranked.filter((m) => {
    const parentId = (m.metadata as any)?.parentId ?? m.id;
    if (seen.has(parentId)) return false;
    seen.add(parentId);
    return true;
  });
  // MMR is greedy, so its first n picks do not depend on how many are asked for. Rounding the depth up to whole
  // blocks (each ordered by score below) keeps every block a topK cuts the same block a larger topK sees, and a
  // default topK 5 call diversifies and hydrates exactly the five it always did.
  const directCandidates = mmrRerank(dedupedAll, cfg.MMR_LAMBDA, Math.ceil(topK / RECALL_BLOCK) * RECALL_BLOCK + (lookaheadActive ? CAP_LOOKAHEAD : 0));
  // A topK larger than the diversified list draws the rest from a deeper dense list, after everything above. The
  // fetch happens only then, but what it adds is the same whatever topK is, and it only ever follows the list, so the
  // head of a smaller topK is a prefix of it.
  const parentOf = (m: VectorizeMatch) => ((m.metadata as any)?.parentId ?? m.id) as string;
  let fillCandidates: VectorizeMatch[] = [];
  if (denseFill && topK > directCandidates.length) {
    try {
      const taken = new Set(directCandidates.map(parentOf));
      fillCandidates = (await denseFill()).filter(m => !taken.has(parentOf(m)) && taken.add(parentOf(m)));
    } catch (e) {
      console.error("Vectorize deep query failed (non-fatal, returning the shorter list):", e);
    }
  }
  markStage("candidateHydration");

  if (!directCandidates.length) return await noResultsWithStanding();

  const directParentIds = directCandidates.map((m) => (m.metadata as any)?.parentId ?? m.id);
  let selectedRoots: ReturnType<typeof selectGraphRoots> = [];
  let rootCandidates: RootCandidate[] = [];
  if (hops > 0) {
    const candidateContent = new Map(rcRows.map(r => [r.id, r.content ?? ""]));
    const rootSeen = new Set<string>();
    // Scoped like everything else here (inScope): a root the caller cannot read must
    // never anchor a traversal, or its id rides out on a readable neighbour's viaFrom
    // (why.graph.from, the MCP "linked from" line, REST related_to). This is a no-op
    // whenever the workspace filter held, since rootReranked already held only the
    // caller's own rows; it only bites when Vectorize rejected the filter and the
    // unfiltered retry handed back another member's private vector.
    rootCandidates = rootReranked.filter(inScope).flatMap(match => {
      const parentId = ((match.metadata as any)?.parentId ?? match.id) as string;
      if (rootSeen.has(parentId)) return [];
      rootSeen.add(parentId);
      const tags = d1Tags.get(parentId) ?? [];
      const localEvidence = localEvidenceOf(match, candidateContent.get(parentId) ?? "", tokens);
      const tagAlignment = queryTags.length ? queryTagOverlap(tags, queryTags, typedHashtags) / queryTags.length : 0;
      const episodicAlignment = ["causal", "chronology"].includes(profile.intent) && tags.includes("kind:episodic") ? 1 : 0;
      const authorityAlignment = ["current", "direct"].includes(profile.intent) && tags.includes("status:canonical") ? 1 : 0;
      return [{ ...match, parentId, rootScore: match.score, evidenceScore: heuristicRootScore.get(parentId) ?? match.score, localEvidence, tags,
        lexicalCoverage: queryCoverage(localEvidence, tokens, distilled).score,
        metadataAlignment: Math.min(1, .6 * tagAlignment + .2 * episodicAlignment + .2 * authorityAlignment),
        semanticRank: semanticRankByParent.get(parentId) }];
    });
    // Diagnostic only: the graph root arm is a second source of candidates (a multi-hop answer arrives through it), so
    // a pool measure that ignored it would call reachable golds unreachable. Appended after the direct pool.
    internal.diagnostics && (internal.diagnostics.candidateIds = [...new Set([...(internal.diagnostics.candidateIds ?? []), ...rootCandidates.map(r => r.parentId)])]);
    // The seat budgets are sized for RECALL_SEED_TOPK, not the caller's topK, so a larger topK cannot change which
    // roots are seeded (and with them the head).
    // One selection per arm, against that arm's own budget: a row the dense arm
    // never returned has no semantic rank, so it cannot take a seat — or a seat
    // in the "semantic" view — from a row that does. The keyword arm still gets
    // the window back when the dense arm does not fill it (lexicalSeedLimit), so
    // a recall with Vectorize down is seeded from as many roots as a healthy one.
    //
    // The second pass labels its picks with the same RootView names, so a
    // keyword-only row can be tagged selectedBy "semantic" — it topped its own
    // partition's rootScore order, which for these rows IS the keyword order.
    // Nothing reads the label as proof of a dense rank: the one consumer,
    // chooseEvidenceSlot's semantic branch, tests semanticRank !== undefined as
    // well, which no row in this partition has.
    const denseRoots = rootCandidates.filter(root => root.semanticRank !== undefined);
    const lexicalRoots = rootCandidates.filter(root => root.semanticRank === undefined);
    const scopeBindings = scope?.bindings.length ?? 0;
    const denseSeats = graphSeedLimit(RECALL_SEED_TOPK, denseRoots.length, scopeBindings);
    selectedRoots = [
      ...selectGraphRoots(denseRoots, denseSeats, cfg.MMR_LAMBDA),
      ...selectGraphRoots(lexicalRoots, lexicalSeedLimit(RECALL_SEED_TOPK, lexicalRoots.length, denseSeats, scopeBindings), cfg.MMR_LAMBDA),
    ];
  }
  const graphSeedIds = selectedRoots.map(x => x.candidate.parentId);
  if (internal.diagnostics && hops > 0) {
    internal.diagnostics.rootSelections = selectedRoots.map(x => ({ id: x.candidate.parentId, selectedBy: x.selectedBy }));
    internal.diagnostics.rejections = [];
  }

  let expanded: GraphNeighbor[] = [];
  if (hops > 0) {
    expanded = await expandGraph(graphSeedIds, { hops, only: internal.workspaceFilter, teamId: internal.teamId, asOf }, env, cfg, identity);
  }
  markStage("graphExpansion");
  if (internal.diagnostics && hops > 0) internal.diagnostics.expandedIds = expanded.map(x => x.id);

  // The graph view can include up to 50 roots and 50 expanded nodes in addition
  // to direct candidates. Keep the union unique and chunked: with a topK above
  // the public route's cap this can span multiple D1 statements, and time
  // filters consume bindings in every statement.
  const allParentIds = [...new Set([
    ...directParentIds,
    ...fillCandidates.map(parentOf),
    ...graphSeedIds,
    ...expanded.map(e => e.id),
  ])];
  // validity: current: a replaced or ended fact must never be presented as current (5.5); as-of (5.7 item 3) instead keeps what was true at T plus belief candidates (confirmed by as-of.ts's belief batch)
  let d1Filters = asOf === undefined
    ? ` AND tags NOT LIKE '%"auto-pattern"%' AND tags NOT LIKE '%"auto-insight"%' AND tags NOT LIKE '%"status:deprecated"%' AND (valid_until IS NULL OR valid_until > ?) AND ${NOT_HELD_SQL} AND ${visibleUnlessHiddenRetractedSql()}`
    : ` AND tags NOT LIKE '%"auto-pattern"%' AND tags NOT LIKE '%"auto-insight"%' AND ${asOfPredicateSql()} AND ${NOT_HELD_SQL}`;
  const filterBindings: (string | number)[] = asOf === undefined ? [now] : asOfPredicateBindings(asOf);
  if (tag) {
    d1Filters += ` AND tags LIKE ? ${TAG_LIKE_ESCAPE}`;
    filterBindings.push(tagLikePattern(tag));
  }
  if (projectFilter) {
    d1Filters += ` AND ${projectFilter.clause}`;
    filterBindings.push(...projectFilter.bindings);
  }
  if (kind && (KIND_VALUES as readonly string[]).includes(kind)) {
    d1Filters += ` AND tags LIKE '%"kind:${kind}"%'`;
  }
  if (after !== undefined) { d1Filters += ` AND created_at >= ?`; filterBindings.push(after); }
  if (before !== undefined) { d1Filters += ` AND created_at < ?`; filterBindings.push(before); }
  // Last filter in, so the scope's bindings are already inside filterBindings
  // when idBatchSize subtracts them from the bound-parameter ceiling — the same
  // accounting every other filter's bindings get.
  if (scope) {
    d1Filters += ` AND ${scopeWhereForIdRead(scope).clause}`;
    filterBindings.push(...scope.bindings);
  }
  // Standing (spec 15 2.8 step 4): appended to the FIRST hydration statement only, as an OR arm that
  // ignores the caller's tag/project/kind/time filters on purpose — a standing instruction fires on
  // topic, not on the caller's result filters. A row this arm returns is never added to allParentIds,
  // so it can only ever leave d1Map unread (below) or be pulled out explicitly for `standing`; it can
  // never enter `matches`.
  const standingArmActive = !semanticUnavailable && standingCandidates.length > 0;
  const standingIds = standingCandidates.map(c => c.id);
  // validity: current: currentValidityAt re-checks what the cache build already filtered, because the cache can be up to 24h stale (spec 15 2.4/2.6)
  // scope-checked: the standing arm carries its own scopeWhereForIdRead(scope) copy, a second predicate group inside the same statement, not inside d1Filters
  const standingClause = standingArmActive
    ? ` OR (id IN (${standingIds.map(() => "?").join(", ")}) AND tags LIKE '%"standing:active"%' AND tags NOT LIKE '%"status:deprecated"%' AND ${NOT_HELD_SQL} AND ${currentValidityAt("", "?")}${scope ? ` AND ${scopeWhereForIdRead(scope).clause}` : ""})`
    : "";
  const standingBindings: (string | number)[] = standingArmActive
    ? [...standingIds, now, ...(scope?.bindings ?? [])]
    : [];

  const d1Rows: Record<string, any>[] = [];
  const idBatchSize = D1_MAX_BOUND_PARAMS - filterBindings.length - standingBindings.length;
  for (let i = 0; i < allParentIds.length; i += idBatchSize) {
    const batch = allParentIds.slice(i, i + idBatchSize);
    const placeholders = batch.map(() => "?").join(", ");
    // The unmarked form on an ordinary batch (or every batch when no standing candidate exists)
    // is BYTE-IDENTICAL to before the standing arm existed (spec 15 2.8's own invariant) — no
    // extra parenthesis, no extra bytes — which a D1 double that matches on the SQL string, not
    // just its meaning, also depends on.
    const withStanding = i === 0 && standingArmActive;
    const { results } = await env.DB.prepare(
      withStanding
        // scope-checked: d1Filters applies scopeWhereForIdRead(scope) above; the standing arm carries its own scopeWhereForIdRead(scope) copy above in standingClause; the lexer cannot see the leading AND inside either JS fragment
        // scope-checked: the superseded_by subquery pins its closer `s` to entries.workspace_id — the outer row's own, already scoped by d1Filters above — so it can never cross a workspace boundary
        // validity: current: d1Filters carries the predicate, and the standing arm carries currentValidityAt separately (5.5)
        ? `SELECT id, content, tags, source, created_at, updated_at, workspace_id, actor_id, valid_from, valid_until,
                  ${supersededBySql("entries")} AS superseded_by_json
             FROM entries WHERE (id IN (${placeholders})${d1Filters})${standingClause}`
        // scope-checked: d1Filters applies scopeWhereForIdRead(scope) above; the lexer cannot see the leading AND inside that JS fragment
        // scope-checked: the superseded_by subquery pins its closer `s` to entries.workspace_id — the outer row's own, already scoped by d1Filters above — so it can never cross a workspace boundary
        // validity: current: d1Filters carries the predicate (5.5)
        : `SELECT id, content, tags, source, created_at, updated_at, workspace_id, actor_id, valid_from, valid_until,
              ${supersededBySql("entries")} AS superseded_by_json
         FROM entries WHERE id IN (${placeholders})${d1Filters}`
    ).bind(...batch, ...filterBindings, ...(withStanding ? standingBindings : [])).all() as { results: Record<string, any>[] };
    d1Rows.push(...results);
  }

  const d1Map = new Map(d1Rows.map((r) => [r.id as string, r]));
  // Which layer a memory lives in, resolved against the caller's own workspace
  // ids: personal and company map to themselves, anything else ('' legacy rows,
  // system insights) reads as "system". Clients use this to offer share/unshare
  // and to badge results.
  const candidateSignalById = new Map(rcRows.map(row => [row.id, row]));
  // Pulled out by id membership, never by iterating d1Rows/d1Map wholesale (spec 15 2.8 step 4): a
  // row that is both a fire and a direct/graph result is looked up separately by each side below, so
  // the result keeps its place in `matches` and the fire still appears in `standing`.
  const standing = standingArmActive
    ? await standingFiresFrom(d1Rows.filter(r => standingIds.includes(r.id as string)))
    : [];
  markStage("finalHydration");

  // Blocks of five in MMR order, each ordered by score: the first block is what a topK 5 call always returned, and a
  // later block only depends on the picks before it, so no topK can reorder a block it does not cut.
  const pickBlocks = Array.from({ length: Math.ceil(directCandidates.length / RECALL_BLOCK) }, (_, b) =>
    directCandidates.slice(b * RECALL_BLOCK, (b + 1) * RECALL_BLOCK).sort((a, c) => c.score - a.score));
  const directMatchOf = (m: VectorizeMatch, score: number): RecallMatch[] => {
    const meta = m.metadata as Record<string, any>;
    const parentId = (meta?.parentId ?? m.id) as string;
    const row = d1Map.get(parentId);
    if (!row) return [];
    const tags = JSON.parse(row.tags ?? "[]");
    const validity = validitySummary({
      createdAt: row.created_at as number,
      validFrom: row.valid_from as number | null | undefined,
      validUntil: row.valid_until as number | null | undefined,
      tags,
      supersededBy: parseSupersededBy(row.superseded_by_json as string | null | undefined),
    });
    return [{
      id: parentId,
      content: row.content as string,
      score,
      createdAt: row.created_at as number,
      updatedAt: (row.updated_at as number | null) ?? (row.created_at as number),
      tags,
      source: row.source as string,
      isUpdate: !!meta?.isUpdate,
      hop: 0,
      workspace: layerOf(identity, row.workspace_id),
      staleAsOf: hasStaleAsOf(tags),
      ...validity,
    }];
  };
  // The direct matches that hydrated, per block. Every position below is decided against these blocks and the picks
  // that made them, never against how many of them survived, and only a topK past the last block can add one.
  const blockMatches = pickBlocks.map(block => block.flatMap(m => directMatchOf(m, m.score)));
  const directMatches: RecallMatch[] = blockMatches.flat();
  // The deeper matches rank below everything above, in dense order, so their scores step down from the lowest.
  const fillFloor = directMatches.length ? Math.min(...directMatches.map(m => m.score)) : 0;
  const fillMatches = fillCandidates.flatMap((m, i) => directMatchOf(m, fillFloor * (1 - 0.01 * (i + 1))));

  // Linked memories compete with the leading picks only (first block; first two for the second slot), whatever topK
  // is. They are the picks, not the survivors: a pick that did not hydrate cannot be a linked memory either.
  const headParentIds = directParentIds.slice(0, RECALL_BLOCK);
  const leadingParentIds = directParentIds.slice(0, 2 * RECALL_BLOCK);
  const maximumRootScore = Math.max(...selectedRoots.map(x => evidenceScoreOf(x.candidate)));
  const normalizedRootDivisor = maximumRootScore > 0 ? maximumRootScore : 1;
  const rootById = new Map(selectedRoots.map(x => [x.candidate.parentId, x.candidate]));
  const rootIdByNode = new Map(selectedRoots.map(x => [x.candidate.parentId, x.candidate.parentId]));
  for (const e of expanded) {
    rootIdByNode.set(e.id, rootIdByNode.get(e.viaFrom) ?? e.viaFrom);
  }
  const replacement = blockMatches[0]?.[GRAPH_SLOT_INDEX];
  const replacementCoverage = replacement ? Math.max(
    queryCoverage(replacement.content, tokens, distilled).score,
    queryCoverage(replacement.content, profile.evidenceTokens, distilled).score,
  ) : 0;
  const expandedMatches: { match: RecallMatch; eligible: boolean; evidenceText: string; coverage: number }[] = expanded.flatMap((e) => {
    const row = d1Map.get(e.id);
    if (!row) return [];
    const root = rootById.get(rootIdByNode.get(e.id) ?? "");
    // Every expanded node descends from a selected seed (expandGraph walks by hop from graphSeedIds and rootIdByNode is filled
    // in that order), so a root is always found; there is no made-up parent score to fall back on. Checked by throwing at
    // this point across the integration, frozen-benchmark and unit suites and both eval variants on core-1k: never reached.
    if (!root) { internal.diagnostics?.rejections?.push({ id: e.id, reason: "no-root" }); return []; }
    const rootScore = evidenceScoreOf(root) / normalizedRootDivisor;
    const evidence = scoreLinkedEvidence({
      parentScore: rootScore,
      parentContent: root?.localEvidence ?? "",
      content: row.content as string,
      queryTokens: tokens,
      evidenceTokens: profile.evidenceTokens,
      corpus: distilled,
      hop: e.hop,
      edgeWeight: e.viaWeight,
      provenance: e.viaProvenance,
      hopDecay: cfg.GRAPH_HOP_DECAY,
      replacementCoverage,
      intent: profile.intent,
      edgeType: e.viaType,
    });
    if (!evidence.eligible) internal.diagnostics?.rejections?.push({ id: e.id, reason: evidence.rejection ?? "weak-neighborhood" });
    const linkedEvidence = queryRelevantWindow(
      row.content as string,
      [...tokens, ...profile.evidenceTokens],
    );
    const evidenceText = `${root?.localEvidence ?? ""}\n${linkedEvidence}`;
    const coverage = queryCoverage(evidenceText, profile.evidenceTokens, distilled).score;
    const tags = JSON.parse(row.tags ?? "[]");
    const validity = validitySummary({
      createdAt: row.created_at as number,
      validFrom: row.valid_from as number | null | undefined,
      validUntil: row.valid_until as number | null | undefined,
      tags,
      supersededBy: parseSupersededBy(row.superseded_by_json as string | null | undefined),
    });
    return [{
      eligible: evidence.eligible,
      evidenceText,
      coverage,
      match: {
        id: e.id,
        content: row.content as string,
        score: evidence.score,
        createdAt: row.created_at as number,
        updatedAt: (row.updated_at as number | null) ?? (row.created_at as number),
        tags,
        source: row.source as string,
        isUpdate: false,
        hop: e.hop,
        workspace: layerOf(identity, row.workspace_id),
        staleAsOf: hasStaleAsOf(tags),
        viaProvenance: e.viaProvenance,
        viaType: e.viaType,
        viaLinkedAt: e.viaLinkedAt,
        viaFrom: e.viaFrom,
        ...validity,
      },
    }];
  });

  const sortedExpanded = expandedMatches
    .sort((a, b) => b.match.score - a.match.score || vectorSortKey(a.match.id).localeCompare(vectorSortKey(b.match.id)));
  if (internal.diagnostics) {
    internal.diagnostics.eligibleRelatedIds = sortedExpanded
      .filter(entry => entry.eligible && !headParentIds.includes(entry.match.id))
      .map(entry => entry.match.id);
  }
  // The first linked memory must be outside the first block of picks; the second outside the first two.
  const eligibleRelated = sortedExpanded.filter(e => e.eligible && !headParentIds.includes(e.match.id)).map(e => e.match);
  const selectedRelated = [
    ...eligibleRelated.slice(0, 1),
    ...eligibleRelated.slice(1).filter(match => !leadingParentIds.includes(match.id)).slice(0, GRAPH_SLOT_INDICES.length - 1),
  ];
  const [firstRelated, secondRelated] = selectedRelated;
  const [block1 = [], block2 = [], ...laterBlocks] = blockMatches;
  // The list is laid out block by block and cut to topK at the end:
  //  - the window is exactly what a topK 5 call returns: the first block's survivors with the first linked memory in
  //    the fifth place (or the fifth survivor when there is none);
  //  - the second block follows, with the second linked memory at rank 10 (or after the block's last item when it
  //    ends sooner); a linked memory is placed against the blocks, never against how many of their picks survived;
  //  - later blocks follow, and everything a deeper dense query adds follows them.
  // A topK past a block only adds that block after everything above it, so a larger topK only appends.
  const baselineMatches: RecallMatch[] = [...block1.slice(0, firstRelated ? GRAPH_SLOT_INDEX : GRAPH_SLOT_INDEX + 1), ...(firstRelated ? [firstRelated] : [])];
  let window: RecallMatch[] = baselineMatches;
  // A direct match the evidence slot pushed out, to be shown where the chosen match used to sit if that was further down.
  let displaced: RecallMatch | undefined;
  let evidenceSlotId: string | undefined;
  if (hops > 0 && baselineMatches.length > GRAPH_SLOT_INDEX) {
    const replacementIndex = GRAPH_SLOT_INDEX;
    const replacementMatch = baselineMatches[replacementIndex];
    const replacementEvidence = queryCoverage(
      replacementMatch.content,
      profile.evidenceTokens,
      distilled,
    ).score;
    const protectedIds = new Set(baselineMatches.slice(0, replacementIndex).map(match => match.id));
    const matchById = new Map<string, RecallMatch>();
    const candidates: EvidenceSlotCandidate[] = [];
    const selectedRootIds = new Set(selectedRoots.map(selection => selection.candidate.parentId));
    const omittedChallenger = rootCandidates
      .filter(root => !selectedRootIds.has(root.parentId) && !headParentIds.includes(root.parentId))
      .filter(root => root.semanticRank !== undefined)
      .sort((a, b) => a.semanticRank! - b.semanticRank!
        || b.rootScore - a.rootScore
        || a.parentId.localeCompare(b.parentId))[0];
    const rootsForEvidence = [
      ...selectedRoots.map(selection => ({ root: selection.candidate, semanticEligible: selection.selectedBy === "semantic" })),
      ...(omittedChallenger ? [{ root: omittedChallenger, semanticEligible: true }] : []),
    ];

    for (const { root, semanticEligible } of rootsForEvidence) {
      if (headParentIds.includes(root.parentId) || protectedIds.has(root.parentId)) continue;
      const row = d1Map.get(root.parentId) ?? candidateSignalById.get(root.parentId);
      if (!row) continue;
      const rowTags = JSON.parse(row.tags ?? "[]") as string[];
      const normalizedRowTags = rowTags.map(value => value.toLowerCase());
      if (normalizedRowTags.some(value => ["auto-pattern", "auto-insight", "status:deprecated"].includes(value))) continue;
      if (asOf === undefined && isHiddenRetractedSystemEntry(rowTags, row.source)) continue;
      // validity: current: candidateSignalById's read has no validity predicate of its own — this is its only current-only check
      const rowValidUntil = (row as { valid_until?: number | null }).valid_until;
      if (rowValidUntil !== null && rowValidUntil !== undefined && Number(rowValidUntil) <= now) continue;
      if (isHeld(rowTags)) continue;
      if (tag && !normalizedRowTags.includes(tag.toLowerCase())) continue;
      if (projectFilter && !normalizedRowTags.some(value => projectTags.has(value))) continue;
      if (kind && !rowTags.includes(`kind:${kind}`)) continue;
      if (after !== undefined && Number(row.created_at) < after) continue;
      if (before !== undefined && Number(row.created_at) >= before) continue;
      const supplemental = queryCoverage(root.localEvidence, profile.evidenceTokens, distilled);
      const match: RecallMatch = {
        id: root.parentId,
        content: row.content as string,
        score: root.rootScore,
        createdAt: row.created_at as number,
        updatedAt: "last_updated" in row
          ? row.last_updated as number
          : ((row as Record<string, any>).updated_at as number | null) ?? (row.created_at as number),
        tags: rowTags,
        source: row.source as string,
        isUpdate: false,
        hop: 0,
        workspace: layerOf(identity, (row as Record<string, unknown>).workspace_id),
        staleAsOf: hasStaleAsOf(rowTags),
        // candidateSignalById's narrower projection carries no valid_from or
        // superseded_by_json; a row that fell back to it degrades to "ended"
        // rather than "replaced" if it was in fact superseded (rare: only hit
        // when a candidate escaped the full hydration read).
        ...validitySummary({
          createdAt: row.created_at as number,
          validFrom: (row as { valid_from?: number | null }).valid_from,
          validUntil: (row as { valid_until?: number | null }).valid_until,
          tags: rowTags,
          supersededBy: parseSupersededBy((row as { superseded_by_json?: string | null }).superseded_by_json),
        }),
      };
      matchById.set(match.id, match);
      candidates.push({
        id: match.id,
        coverage: supplemental.score,
        exactHighIdf: supplemental.exactHighIdf,
        exactMatchCount: exactQueryMatchCount(root.localEvidence, profile.evidenceTokens),
        metadataAlignment: root.metadataAlignment,
        score: evidenceScoreOf(root), // same scale as the linked candidates below (scoreLinkedEvidence reads the pre-blend score)
        source: "omitted-root",
        semanticRank: root.semanticRank,
        semanticEligible,
        lexicalOnly: root.semanticRank === undefined,
      });
    }

    for (const entry of sortedExpanded) {
      if (!entry.eligible || protectedIds.has(entry.match.id) || headParentIds.includes(entry.match.id)) continue;
      const precision = queryCoverage(entry.evidenceText, profile.evidenceTokens, distilled);
      matchById.set(entry.match.id, entry.match);
      candidates.push({
        id: entry.match.id,
        coverage: entry.coverage,
        exactHighIdf: precision.exactHighIdf,
        exactMatchCount: exactQueryMatchCount(entry.evidenceText, profile.evidenceTokens),
        metadataAlignment: 0,
        score: entry.match.score,
        source: "related",
      });
    }

    const chosen = chooseEvidenceSlot({
      coverage: replacementEvidence,
      semanticRank: semanticRankByParent.get(replacementMatch.id),
      semanticAllowed: replacementMatch.hop === 0,
    }, candidates);
    const chosenMatch = chosen && matchById.get(chosen.id);
    if (chosenMatch) {
      evidenceSlotId = chosenMatch.id;
      window = [...baselineMatches.slice(0, replacementIndex), chosenMatch];
      if (replacementMatch.hop === 0) displaced = replacementMatch;
    }
  }
  const taken = new Set(window.map(match => match.id));
  // One pass over what follows the window: drop what the window already shows (it moved up), and put the direct
  // match the evidence slot displaced where the chosen match used to sit, so nothing is lost.
  const follow = (list: RecallMatch[]) => list.flatMap(match => {
    if (!taken.has(match.id)) return [match];
    return displaced && match.id === window[GRAPH_SLOT_INDEX]?.id && !taken.has(displaced.id) ? [displaced] : [];
  });
  const region = follow([...block1.slice(firstRelated ? GRAPH_SLOT_INDEX : GRAPH_SLOT_INDEX + 1), ...block2]);
  const later = follow(laterBlocks.flat());
  // The second linked memory belongs to the second block: a call that stops within the first never sees it. It is
  // the request that decides, not how many picks exist, so a small brain still gets it once topK reaches the block.
  if (secondRelated && topK > RECALL_BLOCK && !taken.has(secondRelated.id)) {
    const own = later.findIndex(match => match.id === secondRelated.id);
    if (own >= 0) later.splice(own, 1); // already listed further down: it moves up to its slot
    region.splice(Math.min(GRAPH_SLOT_INDICES[1] - window.length, region.length), 0, secondRelated);
  }
  const listed = new Set([...window, ...region, ...later].map(match => match.id));
  const preCollapse = [...window, ...region, ...later, ...fillMatches.filter(match => !listed.has(match.id))];
  // Collapse runs before the final cut so duplicates do not use up a result
  // slot; the lookahead above is what leaves later candidates to fill the
  // freed position (4.4, 4.5).
  const { kept: uncollapsed, similarById } = collapseActive ? collapseNearDuplicates(preCollapse) : { kept: preCollapse, similarById: new Map<string, { id: string; createdAt: number }[]>() };
  for (const m of uncollapsed) {
    const similar = similarById.get(m.id);
    if (similar) m.similar = similar;
  }
  // The occupancy cap runs last, on the assembled list, immediately before
  // the final cut (4.3). The graph-linked-evidence slot keeps its position
  // even when collapse moved it, so its pin is resolved against this
  // (post-collapse) list, not the original one.
  const pinnedAt = evidenceSlotId ? uncollapsed.findIndex(m => m.id === evidenceSlotId) : -1;
  const uncapped = capActive ? applyOccupancyCap(uncollapsed, cfg.MIRROR_MAX_SHARE, pinnedAt >= 0 ? pinnedAt : null) : uncollapsed;
  // As-of (5.7 item 7): a belief candidate the as-of hydration predicate let through never takes a
  // ranked slot from an actually-true result; it is set aside here and appended after topK below.
  const standaloneBeliefCandidates = asOf !== undefined ? uncapped.filter(m => m.validityState === "wrong") : [];
  const trueUncapped = asOf !== undefined ? uncapped.filter(m => m.validityState !== "wrong") : uncapped;
  let matches = trueUncapped.slice(0, topK);
  if (explain) {
    // Only what the stages above already computed: nothing is queried or scored here.
    const multipliers = new Map<string, { multipliers: RankMultipliers; ageKnown: boolean }>();
    for (const t of [...(directTraced ?? []), ...rootTraced]) {
      const id = parentOfMatch(t.match);
      if (!multipliers.has(id)) multipliers.set(id, t);
    }
    const fillIds = new Set(fillMatches.map(match => match.id));
    const r3 = (n: number) => Math.round(n * 1000) / 1000;
    for (const m of matches) {
      const applied = multipliers.get(m.id);
      const percentile = rerank.percentiles?.get(m.id);
      const slot: WhySlot = m.id === evidenceSlotId ? "evidence" : m.hop > 0 ? "linked" : fillIds.has(m.id) ? "deeper" : "direct";
      const why: WhyTrace = {
        dense_rank: displayedDenseRank.get(m.id) ?? null,
        keyword_terms: (keywordTrace?.get(m.id) ?? []).map(t => ({ term: t.term, level: t.level, idf: r3(t.idf) })),
        multipliers: applied ? Object.fromEntries(Object.entries(applied.multipliers).map(([k, v]) => [k, r3(v)])) as unknown as RankMultipliers : null,
        rerank_percentile: percentile === undefined ? null : r3(percentile),
        rerank_move: rerankMove.get(m.id) ?? null,
        age_known: applied ? applied.ageKnown : null,
        graph: m.hop > 0 && m.viaProvenance && m.viaType && m.viaFrom ? { provenance: m.viaProvenance, type: m.viaType, from: m.viaFrom } : null,
        slot,
      };
      m.why = why;
    }
  }
  const finalDirectIds = new Set(matches.filter(match => match.hop === 0).map(match => match.id));
  const finalRelated = matches.filter(match => match.hop > 0);
  if (internal.diagnostics) internal.diagnostics.selectedRelatedIds = finalRelated.map(x => x.id);
  if (internal.diagnostics) internal.diagnostics.finalIds = matches.map(match => match.id);
  markStage("selection");

  const presentedDirectIds = finalDirectIds;
  // One statement for every presented id (topK is capped well under D1_MAX_BOUND_PARAMS), so the
  // bump is one subrequest however many results came back.
  if (presentedDirectIds.size) {
    const bumpIds = [...presentedDirectIds];
    ctx.waitUntil(
      // versioning: exempt: counter, not undoable content
      env.DB.prepare(
        `UPDATE entries SET recall_count = recall_count + 1 WHERE id IN (${bumpIds.map(() => "?").join(", ")})`
      ).bind(...bumpIds).run()
        .catch(e => console.error("recall_count update failed (non-fatal):", e))
    );
  }

  // T-0089.5.2 Part A: opt-in (RECALL_LOG, off by default everywhere) and sampled — a
  // no-op below cfg.RECALL_LOG === "on", so this costs nothing on every brain that never
  // turns it on. Never touches `matches`, so ranking is unaffected either way.
  // Part C (05-proof.md, T-0089.5.3): pre-generated here so the response's receipt matches
  // the row this write might land, with no read-back. The write itself stays fire-and-forget
  // (ctx.waitUntil), so a call that loses the daily-cap race still returns this receipt, just
  // with no row behind it — the same "sampled" honesty the log itself already has.
  const receipt = cfg.RECALL_LOG === "on" ? crypto.randomUUID() : receiptHash(query, now);
  ctx.waitUntil(maybeLogRecall(env, cfg, {
    id: receipt,
    workspaceId: identity?.personalWorkspaceId ?? "",
    channel: params.channel ?? "rest",
    query,
    params: { topK, tag: tag ?? null, after: after ?? null, before: before ?? null, kind: kind ?? null, hops, project: params.project?.map(p => p.id) ?? null },
    returnedIds: matches.map(m => m.id),
    now,
  }));

  const maxScore = matches.reduce((mx, m) => Math.max(mx, m.score), 0);
  if (maxScore > 0) for (const m of matches) m.score = m.score / maxScore;

  if (identity) {
    const actorIdFor = (id: string): string =>
      (d1Map.get(id)?.actor_id as string | undefined)
      ?? (candidateSignalById.get(id) as { actor_id?: string } | undefined)?.actor_id
      ?? "";
    const companyMatches = matches.filter((m) => m.workspace === "company");
    const labelMap = await lookupActorLabels(env, companyMatches.map((m) => actorIdFor(m.id)));
    for (const m of companyMatches) {
      m.actorName = resolveActorLabel(actorIdFor(m.id), labelMap, { viewerId: identity.userId, source: m.source });
    }
  }

  // As-of (5.7 items 5-8): the one extra D1 execution, reconstructing text/status at T and
  // attaching retracted beliefs, appended after every actually-true result — never above one.
  let asOfHeader: RecallSearchResult["asOf"];
  if (asOf !== undefined) {
    const enriched = await enrichWithAsOf(matches, standaloneBeliefCandidates, asOf, env, identity, { workspaceFilter: internal.workspaceFilter, teamId: internal.teamId });
    matches = [...enriched.trueMatches, ...enriched.beliefMatches];
    const versionsSince = await getVersionsSince(env);
    asOfHeader = { at: asOf, notRecordedBefore: asOf < versionsSince ? versionsSince : null };
  }

  const compoundStale = computeCompoundStale(matches);

  // T-0102 (final cloud review, MAJOR class): as-of's own redaction already empties `content` for
  // a held-at-T match (resolveAtT), but an entry with no text to add is still noise in a synthesis
  // prompt -- drop it here rather than pass an empty-content row through, so the model never even
  // sees a marker that something was hidden.
  const synthesizable = matches.filter(m => !m.asOfHeld);
  const insight = synthesize && synthesizable.length > 1
    ? await synthesizeInsight(lexicalQuery, synthesizable.map(m => ({ id: m.id, content: m.content })), env, cfg)
    : "";

  markStage("synthesis");
  if (internal.diagnostics) {
    internal.diagnostics.stageMs ??= {};
    internal.diagnostics.stageMs.total = performance.now() - totalStartedAt;
  }

  return { matches, insight, semanticUnavailable, queryUsed: lexicalQuery, queryTokens: tokens, compoundStale, receipt, ...(asOfHeader ? { asOf: asOfHeader } : {}), ...(standing.length ? { standing } : {}) };
}
