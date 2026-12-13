import { describe, it, expect } from "vitest";
import { extractHashtags, extractHashtagsKeepLines } from "../../src/text/hashtags";
import { normalizeCaptureInput } from "../../src/capture/entry";

describe("extractHashtags", () => {
  it("returns empty hashtags and unchanged content when no hashtags present", () => {
    const { cleanContent, hashtags } = extractHashtags("plain text");
    expect(cleanContent).toBe("plain text");
    expect(hashtags).toEqual([]);
  });

  it("extracts a single hashtag and strips it from content", () => {
    const { cleanContent, hashtags } = extractHashtags("note #health");
    expect(cleanContent).toBe("note");
    expect(hashtags).toEqual(["health"]);
  });

  it("extracts multiple hashtags", () => {
    const { cleanContent, hashtags } = extractHashtags("note #health #fitness");
    expect(cleanContent).toBe("note");
    expect(hashtags).toEqual(["health", "fitness"]);
  });

  it("extracts a hashtag mid-sentence and collapses whitespace", () => {
    const { cleanContent, hashtags } = extractHashtags("went #health for a run");
    expect(cleanContent).toBe("went for a run");
    expect(hashtags).toEqual(["health"]);
  });

  it("lowercases hashtags", () => {
    const { cleanContent, hashtags } = extractHashtags("note #Health #FITNESS");
    expect(cleanContent).toBe("note");
    expect(hashtags).toEqual(["health", "fitness"]);
  });

  it("returns empty cleanContent when content is only hashtags", () => {
    const { cleanContent, hashtags } = extractHashtags("#task");
    expect(cleanContent).toBe("");
    expect(hashtags).toEqual(["task"]);
  });

  it("collapses extra whitespace left by removed hashtags", () => {
    const { cleanContent, hashtags } = extractHashtags("a #b c");
    expect(cleanContent).toBe("a c");
    expect(hashtags).toEqual(["b"]);
  });

  it("handles hashtags with underscores and digits", () => {
    const { cleanContent, hashtags } = extractHashtags("note #tag_1 #item2");
    expect(cleanContent).toBe("note");
    expect(hashtags).toEqual(["tag_1", "item2"]);
  });

  it("keeps a hyphenated hashtag as one tag", () => {
    const { cleanContent, hashtags } = extractHashtags("new #motion-idea for the intro");
    expect(cleanContent).toBe("new for the intro");
    expect(hashtags).toEqual(["motion-idea"]);
  });

  it("keeps multi-hyphen tags whole and lowercases them", () => {
    const { cleanContent, hashtags } = extractHashtags("#Long-Form-Video draft #a-b_c");
    expect(cleanContent).toBe("draft");
    expect(hashtags).toEqual(["long-form-video", "a-b_c"]);
  });

  it("does not end a tag with a hyphen: a trailing one stays in the content", () => {
    const { cleanContent, hashtags } = extractHashtags("filed under #motion- then moved on");
    expect(cleanContent).toBe("filed under - then moved on");
    expect(hashtags).toEqual(["motion"]);
  });

  it("does not run a tag across a double hyphen", () => {
    const { cleanContent, hashtags } = extractHashtags("#draft--final");
    expect(cleanContent).toBe("--final");
    expect(hashtags).toEqual(["draft"]);
  });

  it("leaves numeric issue references in the content and does not extract them", () => {
    const { cleanContent, hashtags } = extractHashtags("fixes #298 and #5118 #bug");
    expect(cleanContent).toBe("fixes #298 and #5118");
    expect(hashtags).toEqual(["bug"]);
  });

  it("treats a digits-and-hyphens hashtag like a numeric ref, not a tag", () => {
    const { cleanContent, hashtags } = extractHashtags("closed in #2026-12 sprint, see #298-");
    expect(cleanContent).toBe("closed in #2026-12 sprint, see #298-");
    expect(hashtags).toEqual([]);
  });

  it("still extracts a hyphenated tag that has a letter alongside digits", () => {
    const { hashtags } = extractHashtags("#q4-2026 #2026-q4");
    expect(hashtags).toEqual(["q4-2026", "2026-q4"]);
  });
});

describe("extractHashtagsKeepLines", () => {
  it("preserves multi-line markdown with a list and a fenced code block", () => {
    const input = [
      "Runbook #ops-notes",
      "",
      "1. drain",
      "2. deploy   now",
      "  - nested step",
      "",
      "```sh",
      "npm run deploy",
      "```",
      "",
      "Ticket #4821 #release-train",
    ].join("\n");
    const { cleanContent, hashtags } = extractHashtagsKeepLines(input);
    expect(cleanContent).toBe([
      "Runbook",
      "",
      "1. drain",
      "2. deploy now",
      "  - nested step",
      "",
      "```sh",
      "npm run deploy",
      "```",
      "",
      "Ticket #4821",
    ].join("\n"));
    expect(hashtags).toEqual(["ops-notes", "release-train"]);
  });

  it("trims spaces around newlines and normalizes CRLF", () => {
    const { cleanContent } = extractHashtagsKeepLines("first\t\r\nsecond\t\t line \n");
    expect(cleanContent).toBe("first\nsecond line");
  });

  it("does not indent a line that opened with a hashtag", () => {
    const { cleanContent, hashtags } = extractHashtagsKeepLines("#todo buy milk\n#errand-run call bank");
    expect(cleanContent).toBe("buy milk\ncall bank");
    expect(hashtags).toEqual(["todo", "errand-run"]);
  });

  it("collapses the blank lines a hashtag-only line leaves behind", () => {
    const { cleanContent, hashtags } = extractHashtagsKeepLines("para one\n\n#tag\n\npara two");
    expect(cleanContent).toBe("para one\n\npara two");
    expect(hashtags).toEqual(["tag"]);
  });

  it("agrees with extractHashtags on which tokens are tags", () => {
    const input = "a #motion-idea b #298 c #tag- d #2026-12 e #Mixed_Case";
    expect(extractHashtagsKeepLines(input).hashtags).toEqual(extractHashtags(input).hashtags);
    expect(extractHashtagsKeepLines(input).cleanContent).toBe(extractHashtags(input).cleanContent);
  });

  it("returns empty cleanContent when content is only hashtags", () => {
    const { cleanContent, hashtags } = extractHashtagsKeepLines("#a\n#b-c");
    expect(cleanContent).toBe("");
    expect(hashtags).toEqual(["a", "b-c"]);
  });
});

describe("hashtags never mint a Worker-owned marker", () => {
  const MARKERS = ["owed-to-me", "conflict-held", "rolled-up", "user-edited", "synthesized", "auto-insight", "retracted-source"];

  it.each(MARKERS)("#%s stays in the content and is not a tag (both variants)", (marker) => {
    const input = `Priya #${marker} the slides #deck`;
    for (const extract of [extractHashtags, extractHashtagsKeepLines]) {
      const { cleanContent, hashtags } = extract(input);
      expect(cleanContent).toBe(`Priya #${marker} the slides`);
      expect(hashtags).toEqual(["deck"]);
    }
  });

  it("is case-insensitive about the marker", () => {
    const { cleanContent, hashtags } = extractHashtags("note #Owed-To-Me");
    expect(cleanContent).toBe("note #Owed-To-Me");
    expect(hashtags).toEqual([]);
  });

  it("capture's normalization keeps the marker text and drops it from the tags", () => {
    const { content, tags } = normalizeCaptureInput(
      "Priya #owed-to-me the slides #conflict-held #rolled-up #user-edited #deck-review",
      ["work"],
    );
    expect(content).toBe("Priya #owed-to-me the slides #conflict-held #rolled-up #user-edited");
    expect(tags).toEqual(["work", "deck-review"]);
  });
});

describe("hashtag boundaries", () => {
  it("leaves URL fragments alone", () => {
    const input = "see https://docs.x.com/guide#getting-started and /page/#top #docs";
    const { cleanContent, hashtags } = extractHashtags(input);
    expect(cleanContent).toBe("see https://docs.x.com/guide#getting-started and /page/#top");
    expect(hashtags).toEqual(["docs"]);
  });

  it("leaves a mid-word # and HTML entities alone", () => {
    const { cleanContent, hashtags } = extractHashtags("foo#bar it&#39;s C#");
    expect(cleanContent).toBe("foo#bar it&#39;s C#");
    expect(hashtags).toEqual([]);
  });

  it("still finds tags after punctuation, quotes and at line start", () => {
    const { cleanContent, hashtags } = extractHashtags('(#alpha) "#beta" #gamma,');
    expect(cleanContent).toBe('() "" ,');
    expect(hashtags).toEqual(["alpha", "beta", "gamma"]);
    expect(extractHashtagsKeepLines("one\n#delta two").hashtags).toEqual(["delta"]);
  });
});

describe("extractHashtagsKeepLines: fences and hard breaks", () => {
  it("does not extract or reflow inside ``` and ~~~ fences", () => {
    const input = [
      "Header #snippets",
      "```c",
      "#include <stdio.h>",
      "int   x  = 1;   ",
      "",
      "",
      "```",
      "~~~~css",
      "#main-nav { color: red; }",
      "~~~",
      "still css #not-a-tag",
      "~~~~",
      "after   #tag",
    ].join("\n");
    const { cleanContent, hashtags } = extractHashtagsKeepLines(input);
    expect(cleanContent).toBe([
      "Header",
      "```c",
      "#include <stdio.h>",
      "int   x  = 1;   ",
      "",
      "",
      "```",
      "~~~~css",
      "#main-nav { color: red; }",
      "~~~",
      "still css #not-a-tag",
      "~~~~",
      "after",
    ].join("\n"));
    expect(hashtags).toEqual(["snippets", "tag"]);
  });

  it("treats an unclosed fence as running to the end", () => {
    const { cleanContent, hashtags } = extractHashtagsKeepLines("intro #a\n```\n#define X 1");
    expect(cleanContent).toBe("intro\n```\n#define X 1");
    expect(hashtags).toEqual(["a"]);
  });

  it("keeps a Markdown hard break as two trailing spaces", () => {
    const { cleanContent } = extractHashtagsKeepLines("line one    \nline two \nline three");
    expect(cleanContent).toBe("line one  \nline two\nline three");
  });
});
