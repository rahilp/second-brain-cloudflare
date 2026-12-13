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
 * right after whitespace (any Unicode space), one of `( [ { " ' , ; ! *`, or a
 * non-ASCII Unicode punctuation or separator character (`“#tag”`, `「#tag」`,
 * `、#tag`). Everything else stays in the content: a word character (`C#`,
 * `foo#bar`), and the characters that put a `#` inside a URL or an entity
 * (`/ & - . ? = : % + ~ @` and the like: `/guide#top`, `p-#top`, `&#39;`).
 *
 * A match that would only be part of a longer token is not a hashtag at all,
 * and the whole token stays in the content as written:
 *
 * - followed by a Unicode letter, number or mark (`#co-opération`, `#café`),
 *   or by a hyphen and one (`#a-é`);
 * - followed by `:` and a word character (`#status:canonical`);
 * - a Markdown link destination (`[intro](#getting-started)`) or a reference
 *   definition's (`[intro]: #getting-started`).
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
 *
 * extractHashtags and extractHashtagsKeepLines share all of the above (one
 * line splitter, one fence tracker, one hashtagAt, one limit), so they always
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
const OPENING_PUNCT = /^[\p{P}\p{Z}]$/u;
const ASCII_OPENERS = new Set(['(', '[', '{', '"', "'", ',', ';', '!', '*']);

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
 * True when the `#` at i sits where a hashtag may start (see the module comment).
 * Looks back only over the whitespace and `[label]:` directly before it, never further.
 */
function opensHashtag(text: string, i: number): boolean {
  if (i === 0) return true;
  const prev = charBefore(text, i);
  if (prev === '(') return text[i - 2] !== ']';
  if (ASCII_OPENERS.has(prev)) return true;
  if (/^\s$/u.test(prev)) return !isReferenceDestination(text, i);
  return prev.charCodeAt(0) > 127 && OPENING_PUNCT.test(prev);
}

/** `[label]: #anchor` at the start of a line (after any `>`/indentation): the `#` is a link target. */
function isReferenceDestination(text: string, i: number): boolean {
  let k = i - 1;
  while (k >= 0 && isSpaceOrTab(text[k])) k--;
  if (text[k] !== ':' || text[k - 1] !== ']') return false;
  k -= 2;
  // A label cannot hold an unescaped bracket and CommonMark caps it at 999 characters.
  const floor = k - 999;
  while (k >= 0 && k > floor && text[k] !== '[' && text[k] !== ']' && text[k] !== '\n') k--;
  if (text[k] !== '[') return false;
  k--;
  while (k >= 0 && (isSpaceOrTab(text[k]) || text[k] === '>')) k--;
  return k < 0 || text[k] === '\n';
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
 * Linear in the token's length.
 */
export function hashtagAt(text: string, i: number): { tag: string; end: number } | null {
  if (text.charCodeAt(i) !== 35 /* # */ || !opensHashtag(text, i)) return null;
  const n = text.length;
  let end = i + 1;
  while (end < n && isAsciiWord(text.charCodeAt(end))) end++;
  if (end === i + 1) return null;
  while (end + 1 < n && text[end] === '-' && isAsciiWord(text.charCodeAt(end + 1))) {
    end += 2;
    while (end < n && isAsciiWord(text.charCodeAt(end))) end++;
  }
  if (end < n) {
    const rest = text.slice(end, end + 3);
    if (LETTER_NUMBER_MARK.test(rest)) return null;
    if ((rest[0] === '-' || rest[0] === ':') && WORDISH.test(rest.slice(1))) return null;
  }
  const tag = text.slice(i + 1, end).toLowerCase();
  return isTag(tag) ? { tag, end } : null;
}

/** Hashtags admitted so far against the MAX_INPUT_TAGS budget. */
class TagBudget {
  readonly hashtags: string[] = [];
  private readonly held: Set<string>;
  private readonly found = new Set<string>();
  private room: number;

  constructor(existing: readonly string[] = []) {
    this.held = new Set(existing.map(t => t.trim()).filter(t => t && !isWorkerOwnedTag(t)));
    this.room = MAX_INPUT_TAGS - this.held.size;
  }

  /** True when this tag may be lifted out of the text. */
  admit(tag: string): boolean {
    if (!this.held.has(tag)) {
      if (this.room <= 0) return false;
      this.room--;
      this.held.add(tag);
    }
    if (!this.found.has(tag)) {
      this.found.add(tag);
      this.hashtags.push(tag);
    }
    return true;
  }
}

/** Lifts admitted hashtags out of one line of text. */
function liftLine(line: string, budget: TagBudget): string {
  let i = line.indexOf('#');
  if (i === -1) return line;
  const parts: string[] = [];
  let last = 0;
  while (i !== -1) {
    const hit = hashtagAt(line, i);
    if (hit && budget.admit(hit.tag)) {
      parts.push(line.slice(last, i));
      last = hit.end;
      i = line.indexOf('#', hit.end);
    } else {
      i = line.indexOf('#', i + 1);
    }
  }
  parts.push(line.slice(last));
  return parts.join('');
}

// ---------------------------------------------------------------------------
// Fences
// ---------------------------------------------------------------------------

interface Fence {
  char: string;
  len: number;
  /** Blockquote depth of the opening line; a line with fewer `>` ends the container and the fence. */
  quotes: number;
  /** Column (after the quote markers) of a fence opened in a list item; a less-indented non-blank line ends it. */
  listCol: number | null;
}

/**
 * Reads the container prefix of a line: indentation, blockquote markers (`>`,
 * one optional space after each) and list markers (`-`, `*`, `+`, `1.`, `1)`
 * followed by whitespace), in any combination. Indentation is accepted at any
 * depth so a fence in a deeply nested list still reads as one.
 */
function containerPrefix(line: string): { end: number; quotes: number; quoteEnd: number; inList: boolean } {
  const n = line.length;
  let p = 0, quotes = 0, quoteEnd = 0, inList = false;
  for (;;) {
    while (p < n && isSpaceOrTab(line[p])) p++;
    const c = line[p];
    if (c === '>') {
      p++;
      if (isSpaceOrTab(line[p])) p++;
      quotes++;
      quoteEnd = p;
      inList = false;
      continue;
    }
    let m = -1;
    if ((c === '-' || c === '*' || c === '+') && isSpaceOrTab(line[p + 1])) m = p + 1;
    else {
      let d = p;
      while (d < n && d - p < 9 && line.charCodeAt(d) >= 48 && line.charCodeAt(d) <= 57) d++;
      if (d > p && (line[d] === '.' || line[d] === ')') && isSpaceOrTab(line[d + 1])) m = d + 1;
    }
    if (m === -1) break;
    p = m;
    inList = true;
  }
  return { end: p, quotes, quoteEnd, inList };
}

/** Length of the run of `char` starting at p. */
function runAt(line: string, p: number, char: string): number {
  let q = p;
  while (q < line.length && line[q] === char) q++;
  return q - p;
}

/** A fence opener: ``` or ~~~ (3+) after the container prefix; a backtick fence's info string has no backtick. */
function openFence(line: string): Fence | null {
  const pre = containerPrefix(line);
  const char = line[pre.end];
  if (char !== '`' && char !== '~') return null;
  const len = runAt(line, pre.end, char);
  if (len < 3) return null;
  if (char === '`' && line.indexOf('`', pre.end + len) !== -1) return null;
  return { char, len, quotes: pre.quotes, listCol: pre.inList ? pre.end - pre.quoteEnd : null };
}

const BLANK = /^[ \t]*$/;

/**
 * For a line inside `fence`: "inside" (fenced content), "close" (the closing fence line,
 * itself fenced) or "ended" (the container ended, so the fence did; the line is ordinary text).
 */
function insideFence(line: string, fence: Fence): 'inside' | 'close' | 'ended' {
  const n = line.length;
  let p = 0, quotes = 0, quoteEnd = 0;
  for (;;) {
    let q = p;
    while (q < n && isSpaceOrTab(line[q])) q++;
    if (line[q] !== '>' || quotes === fence.quotes) break;
    p = q + 1;
    if (isSpaceOrTab(line[p])) p++;
    quotes++;
    quoteEnd = p;
  }
  const blank = BLANK.test(line.slice(p));
  // A line without the fence's `>` markers (blank or not) ends the blockquote, and so the fence.
  if (quotes < fence.quotes) return 'ended';
  if (blank) return 'inside';
  let s = p;
  while (s < n && isSpaceOrTab(line[s])) s++;
  if (fence.listCol !== null && s - quoteEnd < fence.listCol) return 'ended';
  const len = runAt(line, s, fence.char);
  return len >= fence.len && BLANK.test(line.slice(s + len)) ? 'close' : 'inside';
}

/**
 * Splits content into lines (CRLF/CR normalized to `\n`) and lifts admitted
 * hashtags from every line outside fenced code. A fenced line comes back with
 * `fenced: true` and its text untouched. Shared by both public variants.
 */
interface ScannedLine {
  /** The line after its indentation, hashtags lifted; a fenced line whole and untouched. */
  text: string;
  indent: string;
  fenced: boolean;
  /** The line as written ended in two spaces (a Markdown hard break). */
  hardBreak: boolean;
}

function scanLines(content: string, options: HashtagOptions = {}): { lines: ScannedLine[]; hashtags: string[] } {
  const budget = new TagBudget(options.existingTags);
  const lines: ScannedLine[] = [];
  let fence: Fence | null = null;

  for (const line of content.replace(/\r\n?/g, '\n').split('\n')) {
    if (fence) {
      const state = insideFence(line, fence);
      if (state !== 'ended') {
        if (state === 'close') fence = null;
        lines.push({ text: line, indent: '', fenced: true, hardBreak: false });
        continue;
      }
      fence = null;
    }
    const opened = openFence(line);
    if (opened) {
      fence = opened;
      lines.push({ text: line, indent: '', fenced: true, hardBreak: false });
      continue;
    }
    // Indentation is split off before extraction, or a line that opened with "#tag "
    // would gain a leading space.
    let k = 0;
    while (k < line.length && isSpaceOrTab(line[k])) k++;
    // endsWith, not / {2,}$/: that regex is quadratic on a long run of inner spaces.
    lines.push({ text: liftLine(line.slice(k), budget), indent: line.slice(0, k), fenced: false, hardBreak: line.endsWith('  ') });
  }
  return { lines, hashtags: budget.hashtags };
}

/**
 * Lifts hashtags into tags and flattens the rest to one line: every whitespace
 * run, newlines included, becomes a single space. This is what capture stores.
 */
export function extractHashtags(content: string, options?: HashtagOptions): { cleanContent: string; hashtags: string[] } {
  const { lines, hashtags } = scanLines(content, options);
  const joined = lines.map(l => l.indent + l.text).join('\n');
  return { cleanContent: joined.replace(/\s+/g, ' ').trim(), hashtags };
}

/**
 * The same extraction, keeping the text's line structure, for a replacement
 * whose shape matters (lists, paragraphs, fenced code). Line endings are
 * normalized to `\n`. Outside a fenced code block:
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
  const { lines, hashtags } = scanLines(content, options);
  const out: string[] = [];
  let lastBlank = false;

  for (const { text, indent, fenced, hardBreak } of lines) {
    if (fenced) {
      out.push(text);
      lastBlank = false;
      continue;
    }
    const body = text.replace(/[ \t]+/g, ' ').trim();
    if (!body) {
      if (!lastBlank) out.push('');
      lastBlank = true;
      continue;
    }
    out.push(indent + body + (hardBreak ? '  ' : ''));
    lastBlank = false;
  }

  return { cleanContent: out.join('\n').trim(), hashtags };
}
