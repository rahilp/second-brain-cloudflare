import { isWorkerOwnedTag, MAX_INPUT_TAGS, MAX_INPUT_TAG_CHARS } from "../tags/system";

/**
 * Hashtags a person meant as tags.
 *
 * A hashtag is `#` followed by ASCII word characters, with single hyphens
 * allowed between word runs: `#motion-idea` is one tag, `motion-idea`, not
 * `motion` plus a stray `-idea` left in the text. A hyphen never starts or ends
 * a tag and two never sit together, so `#tag-` at the end of a clause yields
 * `tag` and leaves the `-` in the content as the punctuation it was.
 *
 * Where a `#` may open a hashtag (opensHashtag): at the start of the text, or
 * right after whitespace (any Unicode space), one of `( [ { " ' , ! *`, or a
 * non-ASCII Unicode punctuation or separator character (`“#tag”`, `「#tag」`,
 * `、#tag`). Everything else stays in the content: a word character (`C#`,
 * `foo#bar`), and the characters that put a `#` inside a URL or an entity
 * (`/ & - . ? = : % + ~ @ ;` and the like: `/guide#top`, `p-#top`, `&#39;`,
 * `https://example.com/a;#setup`). `;` is deliberately not a boundary: glued
 * to a `#` it is a URL path parameter or the tail of an entity far more often
 * than prose, and `a; #tag` (with the space) still opens one.
 *
 * A match that would only be part of a longer token is not a hashtag at all,
 * and the whole token stays in the content as written:
 *
 * - followed by a Unicode letter, number or mark (`#co-opération`, `#café`),
 *   or by a hyphen and one (`#a-é`);
 * - followed by `:` and a word character (`#status:canonical`);
 * - anything in a Markdown inline link destination, whatever precedes its `#`
 *   (`[intro](#getting-started)`, `[intro]( #setup )`, `[a](https://e/a,#setup)`,
 *   `[a](<x y,#z>)`, also with the destination on the next line), and a reference
 *   definition's destination (`[intro]: #getting-started`, `[a\]b]: #x`, also
 *   inside a list item or blockquote, or with the destination on the next line).
 *
 * Three kinds of well-formed match are left in the content too, so nothing a
 * person typed disappears without becoming a tag:
 *
 * - Issue references. A hashtag with no letter or underscore in it — `#298`,
 *   and likewise `#2026-12`, which reads as a date or a ref — is not a tag.
 * - The Worker's own markers (isWorkerOwnedTag: `rolled-up`, `owed-to-me`,
 *   `conflict-held`, ...). They drive recall penalties, brief visibility and
 *   commitment direction, so a hashtag must never mint one.
 * - Anything past the tag limits callers validate against (validInputTags):
 *   a tag longer than MAX_INPUT_TAG_CHARS, and every new tag once the entry
 *   would carry MAX_INPUT_TAGS of the person's own (non-Worker-owned) tags.
 *   The dashboard re-sends those tags on every edit, so a note with a 65th
 *   would become uneditable.
 *
 * Fenced code (``` or ~~~, also inside list items and blockquotes) is never
 * scanned: `#include <stdio.h>` and a CSS `#main-nav` are code, not tags.
 * Indentation is measured in columns with tab stops every 4, as Markdown does,
 * from the start of the line: a tab right after a `>` is its one optional space
 * plus indentation inside the quote. A closing fence may be indented at most 3
 * columns past its container (blockquote, list item); deeper, it is code.
 *
 * extractHashtags and extractHashtagsKeepLines share all of the above (one
 * scanner, one fence tracker, one hashtag test, one limit), so they always
 * agree on what a tag is; they differ only in what they do with the text left
 * behind. Every step is a single linear pass: content can be 128 KB and a
 * Worker request gets a few milliseconds of CPU.
 */

export interface HashtagOptions {
  /**
   * Tags the entry will carry alongside the extracted ones (explicit tags on
   * capture, the base tag set on update). Their non-Worker-owned members count
   * against MAX_INPUT_TAGS; a hashtag already among them takes no new slot.
   */
  existingTags?: readonly string[];
}

const isTag = (body: string) => body.length <= MAX_INPUT_TAG_CHARS && /[A-Za-z_]/.test(body) && !isWorkerOwnedTag(body);

const isAsciiWord = (c: number) =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;

const LETTER_NUMBER_MARK = /^[\p{L}\p{N}\p{M}]/u;
const WORDISH = /^[\p{L}\p{N}\p{M}_]/u;
const UNICODE_SPACE = /^\s$/u;
const OPENING_PUNCT = /^[\p{P}\p{Z}]$/u;

/** `( [ { " ' , ! *` — see the module comment for why `;` is not among them. */
const isAsciiOpener = (c: number) =>
  c === 40 || c === 91 || c === 123 || c === 34 || c === 39 || c === 44 || c === 33 || c === 42;

/** ASCII whitespace as `\s` sees it: space, tab, \n, \v, \f, \r. */
const isAsciiSpace = (c: number) => c === 32 || (c >= 9 && c <= 13);

/** The code point that ends just before index i (surrogate-pair aware). */
function charBefore(text: string, i: number): string {
  const lo = text.charCodeAt(i - 1);
  if (lo >= 0xdc00 && lo <= 0xdfff && i >= 2) {
    const hi = text.charCodeAt(i - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) return text.slice(i - 2, i);
  }
  return text[i - 1];
}

const isSpaceOrTab = (c: string | undefined) => c === ' ' || c === '\t';

/**
 * The UTF-16 unit at k, or -1 outside the text. Every look-around goes through this:
 * an out-of-bounds string read deoptimizes V8's compiled code, and a deopt halfway
 * through 128 KB costs more than the whole scan.
 */
const codeAt = (text: string, k: number) => (k >= 0 && k < text.length ? text.charCodeAt(k) : -1);

const SP = 32, TAB = 9, LF = 10, CR = 13, GT = 62, LT = 60, LBRACK = 91, RBRACK = 93, LPAREN = 40, RPAREN = 41, COLON = 58, BACKSLASH = 92;
const isSpTab = (c: number) => c === SP || c === TAB;
const isEol = (c: number) => c === LF || c === CR;

/** True when the character at j is backslash-escaped: an odd run of `\` sits right before it. */
function isEscaped(text: string, j: number): boolean {
  let b = j - 1;
  while (codeAt(text, b) === BACKSLASH) b--;
  return ((j - 1 - b) & 1) === 1;
}

/**
 * True when the `#` at i sits where a hashtag may start (see the module comment).
 * Looks back only over the whitespace (and at most one line ending) and the
 * `[label]:` / `](` directly before it, never further.
 */
function opensHashtag(text: string, i: number): boolean {
  if (i === 0) return true;
  const c = text.charCodeAt(i - 1);
  if (c < 128) {
    if (c === LPAREN) return codeAt(text, i - 2) !== RBRACK;
    if (isAsciiOpener(c)) return true;
    if (isAsciiSpace(c)) return !isLinkDestination(text, i);
    return false;
  }
  const prev = charBefore(text, i);
  if (UNICODE_SPACE.test(prev)) return !isLinkDestination(text, i);
  return OPENING_PUNCT.test(prev);
}

/**
 * The `#` at i (preceded by whitespace) is a link target: `[x]( #a`, or a reference
 * definition `[label]: #a` at the start of a line (after any indentation, `>` or list
 * markers). Either may put the destination on the next line.
 */
function isLinkDestination(text: string, i: number): boolean {
  let k = i - 1;
  while (isSpTab(codeAt(text, k))) k--;
  // At most one line ending between the opener and its destination, and the
  // destination's line may carry blockquote markers (`>   #a`).
  if (codeAt(text, k) === GT) {
    let j = k;
    while (isSpTab(codeAt(text, j)) || codeAt(text, j) === GT) j--;
    if (j < 0 || isEol(codeAt(text, j))) k = j;
  }
  if (isEol(codeAt(text, k))) {
    if (codeAt(text, k) === LF && codeAt(text, k - 1) === CR) k--;
    k--;
    while (isSpTab(codeAt(text, k))) k--;
  }
  const c = codeAt(text, k);
  if (c === LPAREN) return codeAt(text, k - 1) === RBRACK;
  if (c !== COLON || codeAt(text, k - 1) !== RBRACK || isEscaped(text, k - 1)) return false;
  k -= 2;
  // A label cannot hold an unescaped bracket (`[a\]b]` is one label) and CommonMark caps
  // it at 999 characters. Each scan stops at the unescaped `]` that closed the previous
  // candidate label, so the scans never overlap.
  const floor = k - 999;
  for (let l = codeAt(text, k); k >= 0 && k > floor && !isEol(l) && !((l === LBRACK || l === RBRACK) && !isEscaped(text, k)); l = codeAt(text, --k));
  if (codeAt(text, k) !== LBRACK || isEscaped(text, k)) return false;
  k--;
  // Only container syntax may come before the label on its line.
  for (;;) {
    while (isSpTab(codeAt(text, k)) || codeAt(text, k) === GT) k--;
    const m = codeAt(text, k);
    if ((m === 45 || m === 42 || m === 43 /* - * + */) && isSpTab(codeAt(text, k + 1))) { k--; continue; }
    if ((m === 46 || m === 41 /* . ) */) && isSpTab(codeAt(text, k + 1))) {
      let d = k - 1;
      for (let x = codeAt(text, d); k - d <= 9 && x >= 48 && x <= 57; x = codeAt(text, --d));
      if (d < k - 1) { k = d; continue; }
    }
    break;
  }
  return k < 0 || isEol(codeAt(text, k));
}

/**
 * Inline link destinations: the text after a `](` (past spaces and at most one line
 * ending, whose next line may carry `>` markers), read as CommonMark reads one: `<...>`
 * up to its `>` on the same line (no unescaped `<` inside), or else a run without
 * spaces or control characters that ends at an unbalanced `)`. Nothing in one is a
 * hashtag, whatever comes before its `#`: `[a](https://e/a,#setup)` keeps its fragment.
 * Deliberately conservative: an unbalanced plain destination still counts, and the
 * `[...]` before the `](` is not checked.
 *
 * covers(h) must be asked about increasing h. Every scan only moves forward: a plain
 * destination's later `](` lie inside it (their destinations end no later), so the search
 * resumes at its end, except for a `](` that is its last two characters and may put its
 * own destination on the next line. A `<...>` scan stops at the next `<`, so no two
 * overlap. Linear in the text.
 */
class LinkDestinations {
  /** Next `](` at or after `from`: -2 not looked up yet, -1 none. */
  private open = -2;
  /** The furthest end of the destinations that start at or before the last h asked about. */
  private reach = -1;
  /** A destination already read whose start is past the last h asked about, or -1. */
  private pendingStart = -1;
  private pendingEnd = -1;

  constructor(private readonly text: string, private from = 0) {}

  covers(h: number): boolean {
    for (;;) {
      if (this.pendingStart !== -1) {
        if (this.pendingStart > h) return this.reach > h;
        if (this.pendingEnd > this.reach) this.reach = this.pendingEnd;
        this.pendingStart = -1;
      }
      if (this.open === -2) this.open = this.text.indexOf('](', this.from);
      if (this.open === -1 || this.open + 2 > h) return this.reach > h;
      const p = this.open + 2;
      this.open = -2;
      this.read(p);
    }
  }

  /** Reads the destination after the `(` ending at p - 1: sets pendingStart/End and from. */
  private read(p: number): void {
    const text = this.text;
    let q = p;
    while (isSpTab(codeAt(text, q))) q++;
    if (isEol(codeAt(text, q))) {
      q += codeAt(text, q) === CR && codeAt(text, q + 1) === LF ? 2 : 1;
      while (isSpTab(codeAt(text, q)) || codeAt(text, q) === GT) q++;
    }
    this.from = p;
    const c = codeAt(text, q);
    if (c === -1 || isEol(c)) return; // a blank line ends the paragraph: no destination
    if (c === LT) {
      for (let r = q + 1; ; r++) {
        const d = codeAt(text, r);
        if (d === -1 || isEol(d) || d === LT) return; // not a destination at all
        if (d === BACKSLASH && r + 1 < text.length && !isEol(codeAt(text, r + 1))) r++;
        else if (d === GT) {
          this.pendingStart = q;
          this.pendingEnd = r + 1;
          return;
        }
      }
    }
    let r = q, depth = 0;
    for (;;) {
      const d = codeAt(text, r);
      if (d <= SP || d === 127) break; // includes -1, the end of the text
      if (d === BACKSLASH && codeAt(text, r + 1) > SP) r++;
      else if (d === LPAREN) depth++;
      else if (d === RPAREN) {
        if (depth === 0) break;
        depth--;
      }
      r++;
    }
    this.pendingStart = q;
    this.pendingEnd = r;
    if (r - 2 > p) this.from = r - 2;
  }
}

/**
 * Where the hashtag token at i ends, or -1 when the `#` at i does not open a
 * well-formed, standalone token (boundary, body, and what follows it). Says
 * nothing about whether the body is a tag (isTag).
 */
function tokenEnd(text: string, i: number): number {
  if (text.charCodeAt(i) !== 35 /* # */ || !opensHashtag(text, i)) return -1;
  const n = text.length;
  let end = i + 1;
  while (end < n && isAsciiWord(text.charCodeAt(end))) end++;
  if (end === i + 1) return -1;
  while (end + 1 < n && text.charCodeAt(end) === 45 /* - */ && isAsciiWord(text.charCodeAt(end + 1))) {
    end += 2;
    while (end < n && isAsciiWord(text.charCodeAt(end))) end++;
  }
  if (end < n) {
    const c = text.charCodeAt(end);
    // An ASCII letter, digit or `_` was consumed above, so only a non-ASCII one can follow.
    if (c >= 128) {
      if (LETTER_NUMBER_MARK.test(text.slice(end, end + 2))) return -1;
    } else if ((c === 45 || c === 58 /* - : */) && end + 1 < n) {
      // `-` plus an ASCII word character was consumed above; `:` plus one was not.
      const d = text.charCodeAt(end + 1);
      if (d < 128 ? isAsciiWord(d) : WORDISH.test(text.slice(end + 1, end + 3))) return -1;
    }
  }
  return end;
}

/**
 * The single answer to "is there a hashtag token at position i of text?": the
 * `#` must open a hashtag there (boundary), the body must be well formed and
 * not merely the head of a longer token, and the body must be a tag (has a
 * letter or underscore, fits MAX_INPUT_TAG_CHARS, is not Worker-owned).
 * Returns the lowercased tag and the index just past the token, or null.
 *
 * It knows nothing of fences or of the tag-count limit: callers scanning whole
 * texts should use extractHashtags / extractHashtagsKeepLines, which add both.
 * Reads the text before i for an inline link destination holding it (LinkDestinations),
 * so it is linear in i: for a single position, not for a loop over a text.
 */
export function hashtagAt(text: string, i: number): { tag: string; end: number } | null {
  const end = tokenEnd(text, i);
  if (end === -1 || new LinkDestinations(text).covers(i)) return null;
  const tag = text.slice(i + 1, end).toLowerCase();
  return isTag(tag) ? { tag, end } : null;
}

/** Hashtags admitted so far against the MAX_INPUT_TAGS budget. */
class TagBudget {
  readonly hashtags: string[] = [];
  private readonly held: Set<string>;
  private readonly found = new Set<string>();
  /** isTag per body seen, so a tag repeated thousands of times is judged once. */
  private readonly verdicts = new Map<string, boolean>();
  private room: number;

  constructor(existing: readonly string[] = []) {
    this.held = new Set(existing.map(t => t.trim()).filter(t => t && !isWorkerOwnedTag(t)));
    this.room = MAX_INPUT_TAGS - this.held.size;
  }

  /** True when this lowercased body is a tag and may be lifted out of the text. */
  admit(tag: string): boolean {
    let ok = this.verdicts.get(tag);
    if (ok === undefined) {
      ok = isTag(tag);
      this.verdicts.set(tag, ok);
    }
    if (!ok) return false;
    if (!this.found.has(tag)) {
      if (!this.held.has(tag)) {
        if (this.room <= 0) return false;
        this.room--;
        this.held.add(tag);
      }
      this.found.add(tag);
      this.hashtags.push(tag);
    }
    return true;
  }
}

// ---------------------------------------------------------------------------
// Fences
// ---------------------------------------------------------------------------

interface Fence {
  char: string;
  len: number;
  /** Blockquote depth of the opening line; a line with fewer `>` ends the container and the fence. */
  quotes: number;
  /**
   * Content column (after the quote markers) of the list item holding the fence, whether
   * the fence opened on the item's own line or on a continuation line of it; a
   * less-indented non-blank line ends the item and the fence.
   */
  listCol: number | null;
}

/** The column after `c` when it starts at `col`: a tab advances to the next multiple of 4. */
const advance = (col: number, c: string) => (c === '\t' ? col + 4 - (col % 4) : col + 1);

// containerPrefix's results. Module-level scratch, not an object per line: the scanner
// calls it once per line of up to 128 KB of content. Never read across an await.
let preEnd = 0, preLineEnd = 0, preQuotes = 0, preQuoteEndCol = 0, preLeadCol = 0, preInList = false;
/** Content columns (relative to preQuoteEndCol) of the list markers on the line, outermost first. */
const preMarkerCols: number[] = [];

/**
 * Reads the container prefix of the line text[s, e): indentation, blockquote markers
 * (`>`, one optional space after each) and list markers (`-`, `*`, `+`, `1.`, `1)`
 * followed by whitespace), in any combination. Indentation is accepted at any depth
 * so a fence in a deeply nested list still reads as one. Columns count tabs to the
 * next multiple of 4.
 */
function containerPrefix(text: string, s: number, e: number): void {
  if (preMarkerCols.length) preMarkerCols.length = 0;
  preLineEnd = e;
  // Most lines open with none of the prefix characters (space, tab, `>`, `-`, `*`, `+`, digit).
  const c0 = s < e ? text.charCodeAt(s) : 0;
  if (!(c0 === 32 || c0 === 9 || c0 === 62 || c0 === 45 || c0 === 42 || c0 === 43 || (c0 >= 48 && c0 <= 57))) {
    preEnd = s;
    preQuotes = preQuoteEndCol = preLeadCol = 0;
    preInList = false;
    return;
  }
  let p = s, col = 0, quotes = 0, quoteEndCol = 0, inList = false, leadCol = -1, marker = false;
  for (;;) {
    while (p < e && isSpaceOrTab(text[p])) col = advance(col, text[p++]);
    if (leadCol < 0) leadCol = col;
    if (marker) preMarkerCols.push(col - quoteEndCol);
    marker = false;
    if (p >= e) break;
    const c = text[p];
    if (c === '>') {
      p++;
      col++;
      // The optional space after `>`. A tab counts as that one column; the rest of its
      // width is indentation inside the quote (`>\t` leaves 2 columns at column 0).
      quoteEndCol = p < e && isSpaceOrTab(text[p]) ? col + 1 : col;
      if (quoteEndCol > col) col = advance(col, text[p++]);
      quotes++;
      inList = false;
      leadCol = -1;
      preMarkerCols.length = 0;
      continue;
    }
    let m = -1;
    if ((c === '-' || c === '*' || c === '+') && p + 1 < e && isSpaceOrTab(text[p + 1])) m = p + 1;
    else {
      let d = p;
      while (d < e && d - p < 9 && text.charCodeAt(d) >= 48 && text.charCodeAt(d) <= 57) d++;
      if (d > p && d < e && (text[d] === '.' || text[d] === ')') && d + 1 < e && isSpaceOrTab(text[d + 1])) m = d + 1;
    }
    if (m === -1) break;
    col += m - p;
    p = m;
    inList = true;
    marker = true;
  }
  preEnd = p;
  preQuotes = quotes;
  preQuoteEndCol = quoteEndCol;
  preLeadCol = leadCol;
  preInList = inList;
}

/** Length of the run of `char` starting at p, not past e. */
function runAt(text: string, p: number, e: number, char: string): number {
  let q = p;
  while (q < e && text[q] === char) q++;
  return q - p;
}

/** True when `char` occurs in text[p, e). Bounded by e, unlike indexOf. */
function hasCharIn(text: string, p: number, e: number, char: string): boolean {
  for (; p < e; p++) if (text[p] === char) return true;
  return false;
}

/** True when text[p, e) is only spaces and tabs. */
function blankFrom(text: string, p: number, e: number): boolean {
  while (p < e && isSpaceOrTab(text[p])) p++;
  return p === e;
}

const INSIDE = 0, CLOSE = 1, ENDED = 2;

/**
 * For the line text[s, e) inside `fence`: INSIDE (fenced content), CLOSE (the closing
 * fence line, itself fenced) or ENDED (the container ended, so the fence did; the line
 * is ordinary text).
 */
function insideFence(text: string, s: number, e: number, fence: Fence): number {
  let p = s, col = 0, quotes = 0, quoteEndCol = 0;
  for (;;) {
    let q = p, qc = col;
    while (q < e && isSpaceOrTab(text[q])) qc = advance(qc, text[q++]);
    if (q >= e || text[q] !== '>' || quotes === fence.quotes) break;
    p = q + 1;
    col = qc + 1;
    // As in containerPrefix: a tab after `>` is one column of marker space plus indentation.
    quoteEndCol = p < e && isSpaceOrTab(text[p]) ? col + 1 : col;
    if (quoteEndCol > col) col = advance(col, text[p++]);
    quotes++;
  }
  // A line without the fence's `>` markers (blank or not) ends the blockquote, and so the fence.
  if (quotes < fence.quotes) return ENDED;
  while (p < e && isSpaceOrTab(text[p])) col = advance(col, text[p++]);
  if (p === e) return INSIDE;
  if (fence.listCol !== null && col - quoteEndCol < fence.listCol) return ENDED;
  // A closer may be indented at most 3 columns past its container; deeper, it is content.
  if (col - quoteEndCol - (fence.listCol ?? 0) > 3) return INSIDE;
  const len = runAt(text, p, e, fence.char);
  return len >= fence.len && blankFrom(text, p + len, e) ? CLOSE : INSIDE;
}

// ---------------------------------------------------------------------------
// The scanner
// ---------------------------------------------------------------------------

/** The open list items: their content columns, innermost last, at one blockquote depth. */
class ListItems {
  private readonly cols: number[] = [];
  private quotes = 0;

  /** The innermost open item's content column, or null outside any list. */
  get innermost(): number | null {
    return this.cols.length ? this.cols[this.cols.length - 1] : null;
  }

  /** Follows the line containerPrefix just read: closes the items it is not indented into, opens its own. */
  update(): void {
    if (preEnd === preLineEnd && !preInList) return; // blank, or only `>` markers: no item ends
    if (preQuotes !== this.quotes) {
      this.cols.length = 0;
      this.quotes = preQuotes;
    }
    const lead = preLeadCol - preQuoteEndCol;
    while (this.cols.length && this.cols[this.cols.length - 1] > lead) this.cols.pop();
    for (let j = 0; j < preMarkerCols.length; j++) this.cols.push(preMarkerCols[j]);
  }
}

/** The scan's next-`#` cursor: only ever moves forward, so no line rescans the text after it. */
let hashCursor = -1;

/**
 * The line text[k, e) with its admitted hashtags lifted out, advancing hashCursor past it.
 * Kept out of scan's loop body on purpose: V8 compiles a hot inner loop on its own (OSR)
 * and then deoptimizes on every exit from it, thousands of times over 128 KB.
 */
function liftLine(text: string, k: number, e: number, budget: TagBudget, links: LinkDestinations): string {
  if (hashCursor !== -1 && hashCursor < k) hashCursor = text.indexOf('#', k);
  if (hashCursor === -1 || hashCursor >= e) return text.slice(k, e);
  let body = '';
  let last = k;
  while (hashCursor !== -1 && hashCursor < e) {
    const end = tokenEnd(text, hashCursor);
    if (end !== -1 && !links.covers(hashCursor) && budget.admit(text.slice(hashCursor + 1, end).toLowerCase())) {
      body += text.slice(last, hashCursor);
      last = end;
      hashCursor = text.indexOf('#', end);
    } else {
      hashCursor = text.indexOf('#', hashCursor + 1);
    }
  }
  return body + text.slice(last, e);
}

/** The index of the first character in text[p, e) that is not a space or tab, or e. */
function skipSpTab(text: string, p: number, e: number): number {
  while (p < e && isSpTab(text.charCodeAt(p))) p++;
  return p;
}

/**
 * One pass over content: splits it into lines (`\r\n`, `\r` and `\n` all end a
 * line), tracks fences and the list items they sit in, and lifts admitted hashtags
 * from every line outside fenced code. Returns one output string per line, `\n`
 * between them: a fenced line untouched; any other line as keepLines says
 * (extractHashtagsKeepLines' rules) or, without it, just its text with the
 * hashtags lifted, for extractHashtags to flatten.
 *
 * Every lookahead keeps a cursor that only moves forward (next `\n`, next `\r`,
 * next `#`), so no line rescans the text after it: linear in the content. The loop
 * body has no inner loop of its own (see liftLine).
 */
function scan(content: string, options: HashtagOptions | undefined, keepLines: boolean): { out: string[]; hashtags: string[] } {
  const budget = new TagBudget(options?.existingTags);
  const out: string[] = [];
  const n = content.length;
  let fence: Fence | null = null;
  const items = new ListItems();
  const links = new LinkDestinations(content);
  let lastBlank = false;
  let nextLF = content.indexOf('\n'), nextCR = content.indexOf('\r');
  hashCursor = content.indexOf('#');

  for (let s = 0; ; ) {
    if (nextLF !== -1 && nextLF < s) nextLF = content.indexOf('\n', s);
    if (nextCR !== -1 && nextCR < s) nextCR = content.indexOf('\r', s);
    const e = nextLF === -1 ? (nextCR === -1 ? n : nextCR) : nextCR === -1 ? nextLF : Math.min(nextLF, nextCR);
    const next = codeAt(content, e) === CR && codeAt(content, e + 1) === LF ? e + 2 : e + 1;

    let fenced = false;
    if (fence) {
      const state = insideFence(content, s, e, fence);
      if (state === ENDED) fence = null;
      else {
        if (state === CLOSE) fence = null;
        fenced = true;
      }
    }
    if (!fenced) {
      containerPrefix(content, s, e);
      items.update();
      const char = preEnd < e ? content[preEnd] : '';
      if (char === '`' || char === '~') {
        const len = runAt(content, preEnd, e, char);
        // A backtick fence's info string may not hold a backtick (that is an inline code span).
        if (len >= 3 && (char === '~' || !hasCharIn(content, preEnd + len, e, '`'))) {
          fence = { char, len, quotes: preQuotes, listCol: items.innermost };
          fenced = true;
        }
      }
    }

    if (fenced) {
      out.push(content.slice(s, e));
      lastBlank = false;
    } else {
      // Indentation is split off before extraction, or a line that opened with "#tag "
      // would gain a leading space.
      const k = skipSpTab(content, s, e);
      let body = liftLine(content, k, e, budget, links);
      if (!keepLines) out.push(body);
      else {
        // Normalize only what needs it: most lines have no space run, and most have no
        // edge whitespace (either end at or below a space, or non-ASCII, may be whitespace
        // trim() removes).
        if (body.indexOf('\t') !== -1 || body.indexOf('  ') !== -1) body = body.replace(/[ \t]+/g, ' ').trim();
        else if (body) {
          const first = body.charCodeAt(0), lastC = body.charCodeAt(body.length - 1);
          if (first <= 32 || first >= 128 || lastC <= 32 || lastC >= 128) body = body.trim();
        }
        if (!body) {
          if (!lastBlank) out.push('');
          lastBlank = true;
        } else {
          // A Markdown hard break: the line as written ended in two spaces.
          const hardBreak = e - s >= 2 && content.charCodeAt(e - 1) === 32 && content.charCodeAt(e - 2) === 32;
          out.push(k === s && !hardBreak ? body : content.slice(s, k) + body + (hardBreak ? '  ' : ''));
          lastBlank = false;
        }
      }
    }

    if (e >= n) break;
    s = next;
  }
  return { out, hashtags: budget.hashtags };
}

/**
 * Lifts hashtags into tags and flattens the rest to one line: every whitespace
 * run, newlines included, becomes a single space. This is what capture stores.
 */
export function extractHashtags(content: string, options?: HashtagOptions): { cleanContent: string; hashtags: string[] } {
  const { out, hashtags } = scan(content, options, false);
  return { cleanContent: out.join('\n').replace(/\s+/g, ' ').trim(), hashtags };
}

/**
 * The same extraction, keeping the text's line structure, for a replacement
 * whose shape matters (lists, paragraphs, fenced code). Line endings are
 * normalized to `\n` (a lone `\r` ends a line too). Outside a fenced code block:
 *
 * - within a line, runs of spaces and tabs collapse to one space and trailing
 *   ones go, but a line's leading indentation is kept so a nested list item
 *   or an indented code line stays where it was;
 * - a Markdown hard break (two or more trailing spaces) is kept as two spaces;
 * - a line left with nothing but whitespace becomes empty, and consecutive
 *   empty lines (a line that held only hashtags leaves one behind) become one.
 *
 * Inside a fence, and on the fence lines themselves, nothing is touched. A
 * fence closes on a line of the same character at least as long as the one
 * that opened it with nothing else after it, or when the list item or
 * blockquote holding it ends; an unclosed fence runs to the end, as in
 * Markdown. The whole is trimmed, as capture trims.
 */
export function extractHashtagsKeepLines(content: string, options?: HashtagOptions): { cleanContent: string; hashtags: string[] } {
  const { out, hashtags } = scan(content, options, true);
  return { cleanContent: out.join('\n').trim(), hashtags };
}
