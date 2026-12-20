import type { Env } from "../env";
import { DEFAULTS, type Config } from "../config";
import {
  D1_MAX_BOUND_PARAMS,
  FTS_MATCH_BUDGET,
  FTS_SHORT_TOKEN_SAMPLE,
  KEYWORD_MAX_TOKENS,
  MAX_QUERY_TERMS,
  QUERY_SATURATION_FRACTION,
} from "../constants";
import type { Identity } from "../lib/identity";
import { scopeWhereForRead, type ScopeClause } from "../lib/scope";
import { tokenizeQuery } from "../text/tokenize";
import { CONTENT_LIKE_ESCAPE, contentLikePattern } from "../text/like";
import { extractHashtags } from "../text/hashtags";
import { isTopicTag } from "../compression/eligibility";
import { getTagVocabulary } from "../tags/vocabulary";
import { isWorkerOwnedTag } from "../tags/system";
import { deterministicVariants } from "./query-profile";
import { FTS_LIVENESS_SQL, ftsCountSafeToken, ftsEligibleToken, ftsMatchQuery, ftsReady, ftsShortToken, isFtsLiveRows } from "./fts";

/**
 * How much of the query the vocabulary fallback reads: the first 4,096 characters
 * (cut back to a token boundary). A query names its topic long before that, and the
 * fallback is per known tag, so an uncapped 128 KB query against a large vocabulary
 * cost ~155 ms of a Worker's CPU. Explicit `#hashtags` are still read from the whole
 * query (extractHashtags is one linear pass).
 */
export const VOCABULARY_SCAN_CHARS = 4096;

/** Characters that put a glued `#` inside a URL: `/page/#top`, `?tab=#x`, `&#39`, `/a;#setup`. */
const URLISH_BEFORE_HASH = /^[/?=&.:%+~@;]$/;

/** [A-Za-z0-9_], plus `-` when hyphen is set: the UTF-16 units `[\w-]` matches without the u flag. */
const isAsciiWordOrHyphen = (c: number, hyphen = true) =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || (hyphen && c === 45);

/**
 * Hides from the vocabulary fallback what follows a glued `#` when that is a URL
 * fragment or an identifier, not language. Only a `#` glued to the character before it
 * counts (`#東京`, `[intro](#anchor)` and a `#` opening a run are left alone), and per
 * `#` (whitespace-delimited runs; `,` `'` `/` and CJK text do not end a run):
 *
 * - Inside a URL: the `#` follows a URL-ish character (`/page/#top`, `?tab=#x`, `&#39`,
 *   `/a;#setup`, `https://host/#/team/plan`), or a `://` earlier in its run
 *   (`https://a/guide#intro,hello`). Everything after it in the run is fragment, so the
 *   `#` and the rest of the run are blanked, with a space so the words either side are
 *   not joined; but only when an ASCII word character follows somewhere in the run.
 * - Glued to an ASCII word character or `-` (`foo#bar`, `C#`): only the ASCII
 *   word/hyphen run right after it is the identifier's tail, so only that is blanked,
 *   with hyphens, so whatever precedes the `#` still has a word after it, exactly as
 *   it did in the unblanked text (`c#bar` still does not name `c#`). The `#` itself
 *   stays: `C#/.NET`, `C#'s`, `c#,f#` and `C#.` still name `c#`, `f#` and `.net`, as they
 *   did before 4.2.1, and so does a CJK run (`東京のc#とf#`).
 *
 * Deliberately narrower than hashtag extraction's boundary rule (hashtagAt): that one
 * decides what becomes a tag, and refusing there leaves text in place; here refusing
 * hides text from the fallback, so it hides only what is surely not language.
 */
function blankFragments(text: string): string {
  return text.replace(/\S+/g, run => {
    if (!run.includes("#", 1)) return run;
    const scheme = run.indexOf("://");
    let lastWord = run.length - 1;
    while (lastWord > 0 && !isAsciiWordOrHyphen(run.charCodeAt(lastWord), false)) lastWord--;
    let out = "";
    let from = 0;
    for (let j = 1; j < run.length; j++) {
      if (run.charCodeAt(j) !== 35 /* # */) continue;
      const before = run.charCodeAt(j - 1);
      if (URLISH_BEFORE_HASH.test(run[j - 1]) || (scheme >= 0 && scheme < j)) {
        if (j < lastWord) return `${out}${run.slice(from, j)} `;
      } else if (isAsciiWordOrHyphen(before)) {
        let end = j + 1;
        while (end < run.length && isAsciiWordOrHyphen(run.charCodeAt(end))) end++;
        if (end > j + 1) {
          out += run.slice(from, j + 1) + "-".repeat(end - j - 1);
          from = end;
          j = end - 1;
        }
      }
    }
    return out + run.slice(from);
  });
}

/** The query text the vocabulary fallback reads: capped, fragments blanked, lowercased. */
function vocabularyScanText(query: string): string {
  let text = query;
  if (text.length > VOCABULARY_SCAN_CHARS) {
    let cut = VOCABULARY_SCAN_CHARS;
    // Never end on part of a token: `networking` cut to `net` must not match `net`.
    while (cut > 0 && /[\w-]/.test(text[cut]) && /[\w-]/.test(text[cut - 1])) cut--;
    text = text.slice(0, cut);
  }
  return blankFragments(text).toLowerCase();
}

/** A tag made only of `\w` and `-`: named by the query exactly when it is one of the query's [\w-] runs. */
const WORD_TAG = /^[\w-]+$/;

/** Printable ASCII: for these tags a case-insensitive regex match is a lowercase string match. */
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;

/**
 * Which of knownTags the (lowercased) query names: those that occur with no word
 * character or hyphen on either side, `(?<![\w-])tag(?![\w-])` case-insensitively.
 * Exported for tests, which hold it to exactly that regex.
 *
 * One pass over the query serves all but the rarest tags:
 *
 * - A tag made only of [\w-] is named exactly when it is one of the query's maximal
 *   [\w-] runs: a Set lookup.
 * - Another printable-ASCII tag (`c#`, `status:x`, `a.b`) is indexed by its first token
 *   (its leading [\w-] run, or its first character). An occurrence must start where the
 *   query has that same token at a boundary, so the query's run starts and other
 *   characters are looked up once each and only the tags indexed there are compared.
 *   For an ASCII tag, the case-insensitive regex (no u flag) matches no non-ASCII query
 *   character and ASCII letters only by case, so startsWith on the lowercased tag
 *   against the lowercased query is the same test.
 * - Anything else (`東京`, `café`) keeps the per-tag regex; those are few.
 */
export function namedVocabularyTags(lowerQuery: string, knownTags: readonly string[]): string[] {
  let runs: Set<string> | null = null;
  let punctuated: Set<string> | null = null;
  return knownTags.filter(t => {
    if (WORD_TAG.test(t)) {
      runs ??= new Set(lowerQuery.match(/[\w-]+/g));
      return runs.has(t.toLowerCase());
    }
    if (PRINTABLE_ASCII.test(t)) {
      punctuated ??= namedPunctuatedTags(lowerQuery, knownTags);
      return punctuated.has(t.toLowerCase());
    }
    return new RegExp(`(?<![\\w-])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i").test(lowerQuery);
  });
}

/** The token starting at p: its maximal [\w-] run from p, or the one character there. */
function tokenFrom(s: string, p: number): string {
  if (!isAsciiWordOrHyphen(s.charCodeAt(p))) return s[p];
  let q = p + 1;
  while (q < s.length && isAsciiWordOrHyphen(s.charCodeAt(q))) q++;
  return s.slice(p, q);
}

/** The lowercased printable-ASCII, non-[\w-] tags of knownTags that lowerQuery names. */
function namedPunctuatedTags(lowerQuery: string, knownTags: readonly string[]): Set<string> {
  const byFirstToken = new Map<string, Set<string>>();
  for (const t of knownTags) {
    if (WORD_TAG.test(t) || !PRINTABLE_ASCII.test(t)) continue;
    const lower = t.toLowerCase();
    const first = tokenFrom(lower, 0);
    let set = byFirstToken.get(first);
    if (!set) byFirstToken.set(first, (set = new Set()));
    set.add(lower);
  }
  const named = new Set<string>();
  const n = lowerQuery.length;
  for (let p = 0; p < n; ) {
    const word = isAsciiWordOrHyphen(lowerQuery.charCodeAt(p));
    const token = tokenFrom(lowerQuery, p);
    const candidates = byFirstToken.get(token);
    if (candidates) {
      // A run starts at p, so nothing [\w-] is before it; a lone character needs the check.
      const before = word || p === 0 || !isAsciiWordOrHyphen(lowerQuery.charCodeAt(p - 1));
      if (before) {
        for (const t of candidates) {
          if (!named.has(t) && lowerQuery.startsWith(t, p) && !(p + t.length < n && isAsciiWordOrHyphen(lowerQuery.charCodeAt(p + t.length)))) named.add(t);
        }
      }
    }
    p += token.length;
  }
  return named;
}

/**
 * Tags the query names, for the ranking boost (math.ts queryTagOverlap) and the graph
 * root alignment in search.ts. Never a filter.
 *
 * Hyphenated query tags are returned as written (`motion-idea`); the pre-4.2.1
 * spelling those rows were captured with (`motion`) is matched at comparison time by
 * queryTagOverlap, not added here, so this list stays one entry per intent. See that
 * function for why. That alias applies only to typed hashtags, so recall calls
 * inferQueryTagSignals, which also says which tags those are.
 *
 * Never returns one of the Worker's own markers (isWorkerOwnedTag): hashtag
 * extraction already refuses them, and the vocabulary fallback filters them here.
 *
 * `ctx` is optional only so this stays callable from tests and any future internal
 * caller; pass it wherever there is one, or an aged-out vocabulary is rebuilt on the
 * request's own critical path instead of behind it.
 */
export async function inferQueryTags(query: string, env: Env, ctx?: ExecutionContext, identity?: Identity): Promise<string[]> {
  return (await inferQueryTagSignals(query, env, ctx, identity)).tags;
}

/** inferQueryTags' result plus where each tag came from. */
export interface QueryTagSignals {
  /** Every tag the query names: exactly what inferQueryTags returns. */
  tags: string[];
  /**
   * The subset of tags the person typed as `#hashtags`. Only these may match a row
   * through their pre-4.2.1 spelling (math.ts queryTagOverlap, RerankOptions.typedHashtags):
   * a typed `#motion-idea` was captured as `motion` before 4.2.1, but a tag the
   * vocabulary fallback found in plain words (`notes about ai-agents`) was never
   * typed, so it has no legacy spelling and must boost only rows carrying it exactly.
   */
  typed: string[];
}

/** inferQueryTags, also saying which tags were typed hashtags. Recall's ranking uses this one. */
export async function inferQueryTagSignals(query: string, env: Env, ctx?: ExecutionContext, identity?: Identity): Promise<QueryTagSignals> {
  const { hashtags } = extractHashtags(query);
  if (hashtags.length) return { tags: hashtags, typed: hashtags };

  // Cached (#288): this used to be a full table scan expanded per tag per row, on
  // every recall, and it was 82% of a recall's read cost.
  //
  // System tags describe processing state, not the entry's subject. Keep only
  // topic tags for the ranking boost.
  const knownTags = (await getTagVocabulary(env, ctx, identity)).filter(t => isTopicTag(t) && !isWorkerOwnedTag(t));

  // `bar` in `foo#bar` and `intro` in `https://a/guide#intro` are not named by the
  // query (vocabularyScanText).
  const lowerQuery = vocabularyScanText(query);

  return { tags: namedVocabularyTags(lowerQuery, knownTags), typed: [] };
}

/**
 * The distilled query plus the corpus statistics the distillation already paid
 * for. `df` maps every scanned (normalized, lowercase) term to the number of
 * entries containing it, and `total` is the corpus row count — the real IDF
 * inputs, which fuseDenseAndKeyword would otherwise re-estimate from its
 * fetched sample. Both are null on every path that skipped or lost the scan,
 * so a consumer can trust that non-null stats are complete.
 */
export interface DistilledQuery {
  query: string;
  df: Map<string, number> | null;
  total: number | null;
  /** How df/total were obtained: the FTS index, the LIKE full scan, that scan capped as the FTS counts would be (a common-word query), or skipped (single term). */
  distillSource: "fts" | "like" | "scan" | "shortcut";
}

export interface TimeBounds {
  after?: number;
  before?: number;
}

/** Shared by both the FTS and LIKE df sources so their ranking can never drift apart. */
function rankAndRebuild(
  uniq: string[],
  content: string[],
  tokensOf: Map<string, string[]>,
  df: Map<string, number>,
  total: number,
  // Terms whose df is a sampled guess, not a count (T-0074's short-token sample). They fill
  // slots the counted terms leave, never take one from them: a sample of the
  // newest rows can be wrong about the whole corpus in either direction.
  estimated: ReadonlySet<string> = new Set(),
): string {
  let candidates = uniq.filter(t => (df.get(t) ?? 0) / total <= QUERY_SATURATION_FRACTION);
  if (!candidates.length) candidates = uniq;
  const keep = new Set(
    [...candidates]
      .sort((a, b) => Number(estimated.has(a)) - Number(estimated.has(b)) || (df.get(a) ?? 0) - (df.get(b) ?? 0))
      .slice(0, MAX_QUERY_TERMS)
  );
  const rebuilt = [...new Set(content.filter(w => tokensOf.get(w)!.some(t => keep.has(t))))];
  return rebuilt.length ? rebuilt.join(" ") : content.join(" ");
}

/**
 * One term's scoped, time-bounded df, capped at the saturation point. LIKE is the one definition of df, on every route: the
 * trigram index folds some content characters LIKE does not (the Kelvin sign to "k", long s to "s"), so MATCH finds a superset
 * of LIKE's rows for a term of three or more characters, and MATCH AND LIKE is exactly LIKE, read through the index.
 */
function ftsTermCountStmt(
  env: Env,
  term: string,
  bounds: Readonly<TimeBounds>,
  scope: ScopeClause | null,
  cap: number,
) {
  const match = ftsMatchQuery([term])!; // pre-filtered eligible by the caller
  let timeWhere = "";
  const timeBindings: number[] = [];
  if (bounds.after !== undefined) { timeWhere += " AND e.created_at >= ?"; timeBindings.push(bounds.after); }
  if (bounds.before !== undefined) { timeWhere += " AND e.created_at < ?"; timeBindings.push(bounds.before); }
  const scopeSql = scope ? ` AND ${scope.clause}` : "";
  // scope-checked: the caller's clause IS applied — scopeSql is built as ` AND ${scope.clause}` above and appended here; the lexer sees only the fragment name. workspace_id exists only on entries, not on entries_fts's id/content columns, so the unqualified column in scope.clause resolves unambiguously to e.workspace_id in this join, same as keywordSearchFts in search.ts
  return env.DB.prepare(
    `SELECT count(*) AS n FROM (
       SELECT 1 FROM entries_fts JOIN entries e ON e.rowid = entries_fts.rowid AND e.id = entries_fts.id
       WHERE entries_fts MATCH ? AND e.content LIKE ? ${CONTENT_LIKE_ESCAPE}${timeWhere}${scopeSql}
       LIMIT ?
     )`
  ).bind(match, contentLikePattern(term), ...timeBindings, ...(scope?.bindings ?? []), cap);
}

/** Scoped, time-bounded COUNT(*), batched with the liveness check (one subrequest). Time-bounded callers only — entry_counts has no time dimension. */
async function ftsScopedTotal(
  env: Env,
  bounds: Readonly<TimeBounds>,
  scope: ScopeClause | null,
): Promise<{ liveness: { name: string; sql: string | null }[] | undefined; total: number }> {
  let where = "";
  const bindings: number[] = [];
  if (bounds.after !== undefined) { where += " created_at >= ?"; bindings.push(bounds.after); }
  if (bounds.before !== undefined) { where += `${where ? " AND" : ""} created_at < ?`; bindings.push(bounds.before); }
  if (scope) where += `${where ? " AND" : ""} ${scope.clause}`;
  // scope-checked: the caller's clause IS applied when an identity is present — it is appended into `where` above; the lexer cannot see into a JS-assembled fragment
  const [livenessResult, totalResult] = await env.DB.batch([
    env.DB.prepare(FTS_LIVENESS_SQL),
    env.DB.prepare(`SELECT COUNT(*) AS total FROM entries${where ? ` WHERE${where}` : ""}`)
      .bind(...bindings, ...(scope?.bindings ?? [])),
  ]);
  const totalRow = totalResult.results?.[0] as Record<string, number> | undefined;
  return {
    liveness: livenessResult.results as { name: string; sql: string | null }[] | undefined,
    total: (totalRow?.total as number) ?? 0,
  };
}

/**
 * The read-cost cap on a term's FTS count. Saturation alone (30% of the
 * corpus) is not enough: keywordSearch's cost router (T-0058) sums these same
 * df values against FTS_MATCH_BUDGET, an ABSOLUTE match-count threshold
 * unrelated to corpus size. On a corpus under ~6,700 rows, 30% is smaller than
 * the budget, so capping at the saturation point alone would report a common
 * term as cheaper than it is and route an expensive query to FTS. Flooring
 * the cap at FTS_MATCH_BUDGET + 1 keeps every count exact through the budget's
 * own threshold — the only range the router's `dfSum > FTS_MATCH_BUDGET`
 * comparison depends on — while still bounding the read on a saturating term
 * in a large corpus.
 */
function saturationCap(total: number): number {
  return Math.max(Math.floor(QUERY_SATURATION_FRACTION * total) + 1, FTS_MATCH_BUDGET + 1);
}

/**
 * T-0065: entry_counts' exact, O(1) total for the SAME scope, embedded as a
 * scalar subquery rather than passed as a JS-computed cap — the cap needs
 * total first, and embedding it lets total, every per-term count, AND the
 * liveness check ride in ONE batch (see distillViaFts) instead of a second
 * round trip. CAST(...AS INTEGER) truncates like Math.floor for the
 * non-negative totals here, and multi-arg max() is SQLite's scalar (not
 * aggregate) max, matching saturationCap's formula exactly.
 */
function saturationCapSql(scope: ScopeClause | null): { sql: string; bindings: string[] } {
  const scopeSql = scope ? ` WHERE ${scope.clause}` : "";
  return {
    sql: `(SELECT max(CAST(${QUERY_SATURATION_FRACTION} * COALESCE(SUM(n), 0) AS INTEGER) + 1, ${FTS_MATCH_BUDGET + 1}) FROM entry_counts${scopeSql})`,
    bindings: scope?.bindings ?? [],
  };
}

/** entry_counts' exact, unbounded, scoped total — no time dimension, no cache needed: it costs the same cold or warm. */
function entryCountsTotalStmt(env: Env, scope: ScopeClause | null) {
  const scopeSql = scope ? ` WHERE ${scope.clause}` : "";
  return env.DB.prepare(`SELECT COALESCE(SUM(n), 0) AS total FROM entry_counts${scopeSql}`).bind(...(scope?.bindings ?? []));
}

/** The caller's readable corpus size (entry_counts, exact and O(1)); null when the counter is unavailable. One statement. */
export async function scopedEntryTotal(env: Env, scope: ScopeClause | null): Promise<number | null> {
  try {
    const row = await entryCountsTotalStmt(env, scope).first<{ total: number }>();
    return typeof row?.total === "number" ? row.total : null;
  } catch {
    return null;
  }
}

/** One term's scoped df (MATCH AND LIKE, see ftsTermCountStmt), capped via a SQL subquery on entry_counts (see saturationCapSql) rather than a JS-bound number. No time bounds: those callers use ftsTermCountStmt/ftsScopedTotal instead. */
function ftsTermCountStmtSqlCap(env: Env, term: string, scope: ScopeClause | null) {
  const match = ftsMatchQuery([term])!; // pre-filtered eligible by the caller
  const scopeSql = scope ? ` AND ${scope.clause}` : "";
  const cap = saturationCapSql(scope);
  // scope-checked: the caller's clause IS applied, twice — once in scopeSql
  // (the row filter) and once inside cap.sql (entry_counts' own scope); the
  // lexer sees only the fragment names, both are `scope.clause`.
  return env.DB.prepare(
    `SELECT count(*) AS n FROM (
       SELECT 1 FROM entries_fts JOIN entries e ON e.rowid = entries_fts.rowid AND e.id = entries_fts.id
       WHERE entries_fts MATCH ? AND e.content LIKE ? ${CONTENT_LIKE_ESCAPE}${scopeSql}
       LIMIT ${cap.sql}
     )`
  ).bind(match, contentLikePattern(term), ...(scope?.bindings ?? []), ...cap.bindings);
}

/**
 * A term's distinct trigrams, folded as the trigram tokenizer folds a count-safe term. Every row holding the term holds each
 * of them, so the smallest document count among them in entries_fts_vocab bounds the term's df from above.
 */
export function probeTrigrams(term: string): string[] {
  const cs = [...term.toLowerCase()];
  return [...new Set(cs.slice(2).map((_, i) => cs.slice(i, i + 3).join("")))];
}

/** The most vocabulary lookups one price may take: each reads its trigram's whole doclist (about 0.5 ms at 100k entries). */
const PRICE_MAX_LOOKUPS = 24;

/**
 * The price's lookups, in the order they are taken: one distinct trigram each, with the terms it bounds. Round-robin across
 * terms (each term's first and last trigram, then its middles), so every term's bound starts falling early.
 */
function priceSteps(terms: string[]): { trigram: string; terms: number[] }[] {
  const queues = terms.map(t => {
    const all = probeTrigrams(t);
    const middles = all.slice(1, -1);
    const ordered = all.length <= 2 ? all : [all[0], all[all.length - 1]];
    while (middles.length) ordered.push(middles.splice(Math.floor(middles.length / 2), 1)[0]);
    return ordered;
  });
  const steps = new Map<string, number[]>();
  for (let round = 0; queues.some(q => round < q.length); round++) {
    queues.forEach((q, k) => { if (round < q.length) steps.set(q[round], [...(steps.get(q[round]) ?? []), k]); });
  }
  return [...steps].map(([trigram, ks]) => ({ trigram, terms: [...new Set(ks)] }));
}

/**
 * Every term's df in one statement, from whichever source reads fewer rows. The per-term FTS counts read about two rows per
 * match (the index row and the entries row it joins), up to the saturation cap; one LIKE pass over the scope reads its total.
 * Both apply LIKE as the definition of df (see ftsTermCountStmt), and the caller caps the pass's counts as the counts route
 * caps them, so the route decides the cost and never the df.
 *
 * The price: a term's matches are bounded by its trigrams' document counts in entries_fts_vocab, which count every workspace,
 * so each is scaled by the scope's share of all entries. The pass is taken when these bounds, capped, still sum past the
 * scope's total once every trigram is read, that is when the counts would read at least twice what the pass reads; the
 * margin absorbs a loose bound (common trigrams, rare word). Lookups are lazy (a recursive walk takes the next trigram only
 * while the sum is still past the total), so a query that cannot reach the pass stops early, and one needing more than
 * PRICE_MAX_LOOKUPS keeps the counts without reading the vocabulary.
 *
 * Columns: total, n0..n<k-1> (null on the pass), and `scanned` (null on the counts), a JSON array [COUNT(*), d0..d<k-1>].
 * Null when the binds pass D1's limit.
 */
type DfRoute = "priced" | "counts" | "pass";

function dfCountsStmt(env: Env, terms: string[], scope: ScopeClause | null, route: DfRoute): D1PreparedStatement | null {
  const steps = route === "priced" ? priceSteps(terms) : [];
  if (steps.length > PRICE_MAX_LOOKUPS) return dfCountsStmt(env, terms, scope, "counts");
  const binds: unknown[] = [];
  const bind = (v: unknown) => `?${binds.push(v)}`;
  // Scope values are bound once and referenced by number from every subquery.
  const clause = scope ? scope.clause.replace(/\?/g, (i => () => bind(scope.bindings[i++]))(0)) : "";
  const whereScope = clause ? ` WHERE ${clause}` : "";
  const andScope = clause ? ` AND ${clause}` : "";
  // walk row i holds every term's bound m<k> with lookups 0..i-1 applied, and `e`, lookup i, taken only while their sum is
  // past the total. It ends with the lookups, so a price that settles early reads few rows.
  const bounds = terms.map((_, k) => `m${k}`);
  const trigrams = bind(JSON.stringify(steps.map(st => st.trigram)));
  const masks = bind(JSON.stringify(steps.map(st => st.terms.reduce((mask, k) => mask | (1 << k), 0))));
  const lookup = (i: string) =>
    `min(cap, coalesce((SELECT doc FROM entries_fts_vocab WHERE term = json_extract(${trigrams}, '$[' || (${i}) || ']')), 0) * total / everyone)`;
  const next = bounds.map((m, k) => `CASE WHEN (json_extract(${masks}, '$[' || w.i || ']') >> ${k}) & 1 THEN min(${m}, e) ELSE ${m} END`);
  // total, cap and everyone ride along in each row: reading g once per step would cost a row each.
  const walk = `walk(i, total, cap, everyone, ${bounds.join(", ")}, e) AS (
       SELECT 0, total, cap, everyone, ${bounds.map(() => "cap").join(", ")}, CASE WHEN ${terms.length} * cap > total THEN ${lookup("0")} END FROM g
       UNION ALL
       SELECT w.i + 1, total, cap, everyone, ${next.join(", ")},
         CASE WHEN ${next.join(" + ")} > total AND w.i + 1 < ${steps.length} THEN ${lookup("w.i + 1")} END
       FROM walk w WHERE w.e IS NOT NULL
     )`;
  const priced = route === "priced" && steps.length > 0;
  const price = priced
    // The sum only falls as lookups land, so its minimum is the last row's.
    ? `(SELECT min(${bounds.join(" + ")}) > total FROM walk)`
    : route === "pass" ? "1" : "0";
  // One LIKE pattern per term, shared by its count and the pass, so both routes apply the same definition of df.
  const like = terms.map(t => bind(contentLikePattern(t)));
  const counts = terms.map((t, i) =>
    // scope-checked: the caller's clause IS applied through andScope (scope.clause, placeholders numbered), same join as ftsTermCountStmt
    `CASE WHEN scan THEN NULL ELSE (SELECT count(*) FROM (SELECT 1 FROM entries_fts JOIN entries e ON e.rowid = entries_fts.rowid AND e.id = entries_fts.id WHERE entries_fts MATCH ${bind(ftsMatchQuery([t])!)} AND e.content LIKE ${like[i]} ${CONTENT_LIKE_ESCAPE}${andScope} LIMIT (SELECT cap FROM g))) END AS n${i}`);
  const sums = like.map(p => `SUM(CASE WHEN content LIKE ${p} ${CONTENT_LIKE_ESCAPE} THEN 1 ELSE 0 END)`).join(", ");
  // scope-checked: the caller's clause IS applied to entry_counts, to each FTS count's entries join and to the pass, through
  // whereScope/andScope, which are scope.clause with its placeholders numbered; the lexer sees only the fragment names.
  // `everyone` is unscoped on purpose: it only scales the vocabulary's all-workspace counts, and never reaches a result.
  const sql = `WITH RECURSIVE g AS MATERIALIZED (
       SELECT total, everyone, max(CAST(${QUERY_SATURATION_FRACTION} * total AS INTEGER) + 1, ${FTS_MATCH_BUDGET + 1}) AS cap
       FROM (${priced
         // One read of entry_counts for both: the scope's total and, to scale the all-workspace vocabulary, everyone's.
         ? `SELECT COALESCE(SUM(CASE WHEN ${clause || "1"} THEN n END), 0) AS total, max(COALESCE(SUM(n), 0), 1) AS everyone FROM entry_counts`
         : `SELECT COALESCE(SUM(n), 0) AS total, 1 AS everyone FROM entry_counts${whereScope}`})
     ),${priced ? `\n     ${walk},` : ""}
     p AS MATERIALIZED (SELECT total, cap, ${price} AS scan FROM g)
     SELECT total, ${counts.join(", ")},
       CASE WHEN scan THEN (SELECT json_array(COUNT(*), ${sums}) FROM entries${whereScope}) END AS scanned
     FROM p`;
  if (binds.length <= D1_MAX_BOUND_PARAMS) return env.DB.prepare(sql).bind(...binds);
  return route === "priced" ? dfCountsStmt(env, terms, scope, "counts") : null;
}

/**
 * T-0074: a too-short token's df, estimated from the newest
 * FTS_SHORT_TOKEN_SAMPLE readable rows. The index cannot count it and the
 * exact count reads the whole partition. The sample is a bounded read that
 * usually tells a saturated substring ("io", "am") from a specific word ("ox",
 * a two-character CJK word), but it sees only recent rows, so on a corpus whose
 * recent rows differ from the rest it can be wrong either way. That is why
 * rankAndRebuild never lets it outrank a counted term.
 */
function shortTermSampleStmt(env: Env, terms: string[], bounds: Readonly<TimeBounds>, scope: ScopeClause | null) {
  const conds: string[] = [];
  const timeBindings: number[] = [];
  if (bounds.after !== undefined) { conds.push("created_at >= ?"); timeBindings.push(bounds.after); }
  if (bounds.before !== undefined) { conds.push("created_at < ?"); timeBindings.push(bounds.before); }
  if (scope) conds.push(scope.clause);
  const sums = terms.map((_, i) => `COALESCE(SUM(CASE WHEN content LIKE ? ${CONTENT_LIKE_ESCAPE} THEN 1 ELSE 0 END), 0) AS d${i}`).join(", ");
  // scope-checked: the caller's clause IS applied when an identity is present — it is pushed into `conds` above; the lexer cannot see into a JS-assembled fragment
  return env.DB.prepare(
    `SELECT COUNT(*) AS n, ${sums} FROM (SELECT content FROM entries${conds.length ? ` WHERE ${conds.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT ?)`
  ).bind(...terms.map(contentLikePattern), ...timeBindings, ...(scope?.bindings ?? []), FTS_SHORT_TOKEN_SAMPLE);
}

/**
 * T-0059/T-0065: df/total via the FTS index instead of a full LIKE scan.
 * No time bounds (the common case): entry_counts' total is exact and O(1),
 * so total, every per-term count, and the liveness check ride in ONE batch
 * always — cold costs the same as warm, and there is no cache to go stale.
 * Time-bounded calls keep the two-batch shape (liveness+total, then counts
 * with a JS-computed cap): entry_counts has no time dimension, so their
 * total still comes from a scoped, bounded COUNT(*) on entries. Returns null
 * on any disqualifier (index not live, empty corpus) so the caller falls
 * back to the existing LIKE statement.
 */
async function distillViaFts(
  dfTerms: string[],
  shortTerms: string[],
  env: Env,
  bounds: Readonly<TimeBounds>,
  scope: ScopeClause | null,
): Promise<{ df: Map<string, number>; total: number; scanned?: { df: Map<string, number>; total: number } } | null> {
  const hasBounds = bounds.after !== undefined || bounds.before !== undefined;

  let total: number;
  let liveness: { name: string; sql: string | null }[] | undefined;
  let countResults: { results?: unknown[] }[];
  let scanned: { df: Map<string, number>; total: number } | undefined;

  // A short term's df is sampled on the FTS route only, so its query keeps the counts.
  const combined = hasBounds ? null : dfCountsStmt(env, dfTerms, scope, shortTerms.length ? "counts" : "priced");
  if (combined) {
    const results = await env.DB.batch([
      env.DB.prepare(FTS_LIVENESS_SQL),
      combined,
      ...(shortTerms.length ? [shortTermSampleStmt(env, shortTerms, bounds, scope)] : []),
    ]);
    liveness = results[0].results as { name: string; sql: string | null }[] | undefined;
    const row = (results[1].results?.[0] ?? {}) as Record<string, unknown>;
    total = (row.total as number) ?? 0;
    countResults = [
      ...dfTerms.map((_, i) => ({ results: [{ n: row[`n${i}`] }] })),
      ...results.slice(2),
    ];
    if (typeof row.scanned === "string") {
      const [scanTotal, ...counts] = JSON.parse(row.scanned) as (number | null)[];
      const cap = saturationCap(total);
      const exact = new Map(dfTerms.map((t, i) => [t, counts[i] ?? 0]));
      // Capped as the FTS counts would be: min(df, cap) is exactly what a LIMIT cap count returns.
      countResults = dfTerms.map(t => ({ results: [{ n: Math.min(exact.get(t)!, cap) }] }));
      scanned = { df: exact, total: scanTotal ?? 0 };
    }
  } else if (!hasBounds) {
    const results = await env.DB.batch([
      env.DB.prepare(FTS_LIVENESS_SQL),
      entryCountsTotalStmt(env, scope),
      ...dfTerms.map(t => ftsTermCountStmtSqlCap(env, t, scope)),
      ...(shortTerms.length ? [shortTermSampleStmt(env, shortTerms, bounds, scope)] : []),
    ]);
    liveness = results[0].results as { name: string; sql: string | null }[] | undefined;
    const totalRow = results[1].results?.[0] as Record<string, number> | undefined;
    total = (totalRow?.total as number) ?? 0;
    countResults = results.slice(2);
  } else {
    const scoped = await ftsScopedTotal(env, bounds, scope);
    liveness = scoped.liveness;
    total = scoped.total;
    if (!isFtsLiveRows(liveness) || !total) return null;
    const cap = saturationCap(total);
    countResults = await env.DB.batch([
      ...dfTerms.map(t => ftsTermCountStmt(env, t, bounds, scope, cap)),
      ...(shortTerms.length ? [shortTermSampleStmt(env, shortTerms, bounds, scope)] : []),
    ]);
  }

  if (!isFtsLiveRows(liveness) || !total) return null;
  const df = new Map(dfTerms.map((t, i) => {
    const row = countResults[i].results?.[0] as Record<string, number> | undefined;
    return [t, (row?.n as number) ?? 0];
  }));
  if (shortTerms.length) {
    const sample = countResults[dfTerms.length].results?.[0] as Record<string, number> | undefined;
    const n = sample?.n ?? 0;
    // Laplace-smoothed so an unseen token reads as rare-but-possible, not as absent from the corpus (which would inflate its IDF past any counted term's).
    shortTerms.forEach((t, i) => df.set(t, Math.min(total, Math.ceil((((sample?.[`d${i}`] ?? 0) + 1) * total) / (n + 2)))));
  }
  return { df, total, scanned };
}

export async function distillToRareTerms(
  query: string,
  env: Env,
  config: Readonly<Config> = DEFAULTS,
  bounds: Readonly<TimeBounds> = {},
  identity?: Identity,
  only?: "personal" | "company",
  teamId?: string,
): Promise<DistilledQuery> {
  const words = query.split(/\s+/).filter(Boolean);
  // One vocabulary for the whole pipeline (#326): the terms counted here are the
  // ones the keyword arm binds, so corpus IDF covers everything fusion asks
  // about — search.ts requires all-or-nothing coverage.
  const tokensOf = new Map<string, string[]>();
  // A word is judged with the whole query: a scaffolding word ("wants") is a term only when nothing else in the query is.
  const queryTokens = new Set(tokenizeQuery(query));
  for (const w of words) if (!tokensOf.has(w)) tokensOf.set(w, tokenizeQuery(w).filter(t => queryTokens.has(t)));
  const content = words.filter(w => tokensOf.get(w)!.length > 0);
  const uniq = [...new Set(content.flatMap(w => tokensOf.get(w)!))].slice(0, KEYWORD_MAX_TOKENS);
  // keywordSearch's budget check needs df for every retrieval token, and
  // retrieval appends deterministicVariants — plural/stemmed forms this scan
  // would otherwise never count ("widgets gadgets" would route to FTS on a
  // corpus the singular routes to LIKE). They join a separate list for the df
  // statement only: `uniq` stays exactly as it is, so keep/rebuilt still rank
  // original content terms alone. Originals win the KEYWORD_MAX_TOKENS cap
  // and variants only fill the slots they leave; a variant left without a df
  // entry (cap bound) keeps the router's FTS default.
  const evidence = tokenizeQuery(query).slice(0, KEYWORD_MAX_TOKENS);
  const dfTerms = [...new Set([...uniq, ...deterministicVariants(query, evidence)])].slice(0, KEYWORD_MAX_TOKENS);
  // Nothing to rank with at most one distinct term. A single whitespace word can
  // carry several terms once it is CJK; that case goes on to the scan.
  if (content.length <= 1 && uniq.length <= 1) {
    return { query: content.length ? content.join(" ") : query, df: null, total: null, distillSource: "shortcut" };
  }

  // One bound parameter and one SUM column per term, so this scan is bounded by
  // the same ceiling as the keyword clause it feeds. Sharing the constant is
  // what makes that true rather than coincidental: the widest set ranked here
  // is the widest set search.ts can carry, in either direction.
  // The DF denominator is the caller's readable corpus, not the deployment's:
  // another workspace's rows must not be able to saturate a term out of (or
  // inflate a term's rarity within) this caller's query.
  const scope = identity ? scopeWhereForRead(identity, { layer: only, teamId }) : null;

  // T-0059: prefer the FTS index over the full LIKE scan when it is live and
  // every term can be counted through it with no risk of a different answer
  // than LIKE would give (ftsCountSafeToken — LIKE folds ASCII case only,
  // trigram folds Unicode case). T-0074: a term too short for the index is not
  // a disqualifier when other terms can be counted; the scan it would force
  // reads the whole partition, so its df is sampled from the newest rows instead
  // (shortTermSampleStmt).
  // Any other disqualifier, or a thrown error, falls through to the existing
  // LIKE statement below, unchanged.
  const shortTerms = dfTerms.filter(ftsShortToken);
  const countTerms = dfTerms.filter(t => !ftsShortToken(t));
  if (countTerms.length && countTerms.every(t => ftsEligibleToken(t) && ftsCountSafeToken(t)) && await ftsReady(env)) {
    try {
      const viaFts = await distillViaFts(countTerms, shortTerms, env, bounds, scope);
      // Every original term saturated and at least one count hit its LIMIT
      // cap: the capped counts can no longer order the terms against each
      // other, so the FTS ranking could differ from LIKE's. Discard them and
      // count exactly through the LIKE fallback — the byte-identical
      // statement below.
      const counted = uniq.filter(t => !ftsShortToken(t));
      const unrankable = !!viaFts
        && counted.every(t => (viaFts.df.get(t) ?? 0) / viaFts.total > QUERY_SATURATION_FRACTION)
        && counted.some(t => (viaFts.df.get(t) ?? 0) === saturationCap(viaFts.total));
      if (viaFts && !unrankable) {
        const { df, total } = viaFts;
        return { query: rankAndRebuild(uniq, content, tokensOf, df, total, new Set(shortTerms)), df, total, distillSource: viaFts.scanned ? "scan" : "fts" };
      }
      // The pass already holds what the LIKE fallback below would count (the same terms, scope and rows).
      if (viaFts?.scanned) {
        const { df, total } = viaFts.scanned;
        if (!total) return { query: content.join(" "), df: null, total: null, distillSource: "like" };
        return { query: rankAndRebuild(uniq, content, tokensOf, df, total), df, total, distillSource: "like" };
      }
    } catch (e) {
      console.error("FTS distillation count failed (degrading to LIKE):", e);
    }
  }

  try {
    // LIKE folds ASCII case only while the trigram index folds all of Unicode, so on this path a df can
    // undercount rows that differ only by non-ASCII case. An undercount could make planFtsMatch treat the OR
    // tier as holding every match (and leave out its AND tier) when it would truncate, but only for a query
    // whose matches differ from the counted ones by non-ASCII case in hundreds of rows.
    const sums = dfTerms.map((_, i) => `SUM(CASE WHEN content LIKE ? ${CONTENT_LIKE_ESCAPE} THEN 1 ELSE 0 END) AS d${i}`).join(", ");
    let where = "";
    const timeBindings: number[] = [];
    if (bounds.after !== undefined) {
      where += " created_at >= ?";
      timeBindings.push(bounds.after);
    }
    if (bounds.before !== undefined) {
      where += `${where ? " AND" : ""} created_at < ?`;
      timeBindings.push(bounds.before);
    }
    if (scope) {
      where += `${where ? " AND" : ""} ${scope.clause}`;
    }
    // scope-checked: the caller's clause IS applied when an identity is present — it is appended into `where` above; the lexer cannot see into a JS-assembled fragment
    const row = await env.DB.prepare(`SELECT COUNT(*) AS total, ${sums} FROM entries${where ? ` WHERE${where}` : ""}`)
      .bind(...dfTerms.map(contentLikePattern), ...timeBindings, ...(scope?.bindings ?? [])).first() as Record<string, number> | null;
    if (!row || !row.total) return { query: content.join(" "), df: null, total: null, distillSource: "like" };
    const total = row.total;
    const df = new Map(dfTerms.map((t, i) => [t, (row[`d${i}`] as number) ?? 0]));
    return { query: rankAndRebuild(uniq, content, tokensOf, df, total), df, total, distillSource: "like" };
  } catch {
    return { query: content.join(" "), df: null, total: null, distillSource: "like" };
  }
}

/** Test seam: every term's df through one forced route of dfCountsStmt, capped as distillation uses it. Null when the statement cannot be built. */
export async function dfThroughRoute(env: Env, terms: string[], scope: ScopeClause | null, route: "counts" | "pass"): Promise<Map<string, number> | null> {
  const stmt = dfCountsStmt(env, terms, scope, route);
  if (!stmt) return null;
  const row = ((await stmt.all()).results?.[0] ?? {}) as Record<string, unknown>;
  const cap = saturationCap((row.total as number) ?? 0);
  if (typeof row.scanned === "string") {
    const [, ...counts] = JSON.parse(row.scanned) as (number | null)[];
    return new Map(terms.map((t, i) => [t, Math.min(counts[i] ?? 0, cap)]));
  }
  return new Map(terms.map((t, i) => [t, (row[`n${i}`] as number) ?? 0]));
}
