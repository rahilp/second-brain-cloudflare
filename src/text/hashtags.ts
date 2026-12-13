import { isWorkerOwnedTag } from "../tags/system";

/**
 * Hashtags a person meant as tags.
 *
 * A hashtag is `#` followed by word characters, with single hyphens allowed
 * between word runs: `#motion-idea` is one tag, `motion-idea`, not `motion`
 * plus a stray `-idea` left in the text. A hyphen never starts or ends a tag
 * and two never sit together, so `#tag-` at the end of a clause yields `tag`
 * and leaves the `-` in the content as the punctuation it was.
 *
 * The `#` only opens a hashtag at the start of the text or after a character
 * that is not a word character, `/` or `&`, so a URL fragment
 * (`https://x.com/guide#getting-started`, `/page/#top`), a mid-word `foo#bar`
 * and an HTML entity (`&#39;`) stay in the content. `(#tag)`, `"#tag"` and a
 * line that opens with `#tag` are still tags.
 *
 * Three kinds of match are left in the content as written and not extracted,
 * so nothing a person typed disappears without becoming a tag:
 *
 * - Issue references. A synced GitHub PR body carrying "#298" and "#5118"
 *   arrived as a row tagged with twenty numbers, which is both noise and a
 *   filter nobody can use. A hashtag with no letter or underscore in it —
 *   `#298`, and likewise `#2026-12`, which reads as a date or a ref, not a
 *   topic — is not a tag.
 * - The Worker's own markers (isWorkerOwnedTag: `rolled-up`, `owed-to-me`,
 *   `conflict-held`, `user-edited`, `synthesized`, ...). They drive recall
 *   penalties, brief visibility and commitment direction, so a hashtag must
 *   never mint one: `Priya #owed-to-me the slides` keeps its text and gains
 *   no tag. Caller-supplied tags go through stripNewReservedTags; hashtags
 *   are lifted after that guard, so this is their equivalent.
 *
 * Both variants below share this one pattern and this one test, so they always
 * agree on what a tag is; they differ only in what they do with the text left
 * behind.
 */
const HASHTAG_PATTERN = /(?<![\w/&])#\w+(?:-\w+)*/g;

const isTag = (body: string) => /[A-Za-z_]/.test(body) && !isWorkerOwnedTag(body);

function lift(content: string): { stripped: string; hashtags: string[] } {
  const hashtags = (content.match(HASHTAG_PATTERN) ?? [])
    .map(t => t.slice(1).toLowerCase())
    .filter(isTag);
  const stripped = content.replace(HASHTAG_PATTERN, m => (isTag(m.slice(1).toLowerCase()) ? '' : m));
  return { stripped, hashtags };
}

/**
 * Lifts hashtags into tags and flattens the rest to one line: every whitespace
 * run, newlines included, becomes a single space. This is what capture stores.
 */
export function extractHashtags(content: string): { cleanContent: string; hashtags: string[] } {
  const { stripped, hashtags } = lift(content);
  return { cleanContent: stripped.replace(/\s+/g, ' ').trim(), hashtags };
}

/** A ``` or ~~~ fence line (up to three spaces of indentation, as Markdown allows). */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;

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
 * Inside a ``` or ~~~ fence, and on the fence lines themselves, nothing is
 * extracted and nothing is touched: `#include <stdio.h>` and a CSS `#main-nav`
 * are code, not tags. A fence closes on a line of the same character at least
 * as long as the one that opened it; an unclosed fence runs to the end, as in
 * Markdown. The whole is trimmed, as capture trims.
 */
export function extractHashtagsKeepLines(content: string): { cleanContent: string; hashtags: string[] } {
  const hashtags: string[] = [];
  const out: string[] = [];
  let fence: { char: string; len: number } | null = null;
  let lastBlank = false;

  for (const line of content.replace(/\r\n?/g, '\n').split('\n')) {
    if (fence) {
      out.push(line);
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.len) fence = null;
      lastBlank = false;
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (open) {
      fence = { char: open[1][0], len: open[1].length };
      out.push(line);
      lastBlank = false;
      continue;
    }

    // Indentation is read before extraction, or a line that opened with "#tag "
    // would gain a leading space.
    const indent = /^[ \t]*/.exec(line)![0];
    const { stripped, hashtags: found } = lift(line.slice(indent.length));
    hashtags.push(...found);
    const body = stripped.replace(/[ \t]+/g, ' ').trim();
    if (!body) {
      if (!lastBlank) out.push('');
      lastBlank = true;
      continue;
    }
    out.push(indent + body + (/ {2,}$/.test(line) ? '  ' : ''));
    lastBlank = false;
  }

  return { cleanContent: out.join('\n').trim(), hashtags };
}
