import { describe, it, expect } from "vitest";
import { extractHashtags, extractHashtagsKeepLines, hashtagAt } from "../../src/text/hashtags";
import { MAX_INPUT_TAGS, MAX_INPUT_TAG_CHARS, validInputTags } from "../../src/tags/system";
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
  const MARKERS = ["owed-to-me", "conflict-held", "rolled-up", "user-edited", "synthesized", "auto-insight", "retracted-source", "digest-retired"];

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

const BOTH = [extractHashtags, extractHashtagsKeepLines] as const;

describe("fences inside containers", () => {
  it("a fence inside a list item closes on its indented closer, and text after it is scanned", () => {
    const input = "- ```c\n  #include <stdio.h>\n  ```\nafter #topic";
    const { cleanContent, hashtags } = extractHashtagsKeepLines(input);
    expect(cleanContent).toBe("- ```c\n  #include <stdio.h>\n  ```\nafter");
    expect(hashtags).toEqual(["topic"]);
    expect(extractHashtags(input).hashtags).toEqual(["topic"]);
  });

  it("an unclosed fence in a list item ends with the item", () => {
    const { cleanContent, hashtags } = extractHashtagsKeepLines("- ```c\n  #include <stdio.h>\n\nafter #topic");
    expect(cleanContent).toBe("- ```c\n  #include <stdio.h>\n\nafter");
    expect(hashtags).toEqual(["topic"]);
  });

  it("a blockquoted fence keeps CSS selectors, and ends with the quote", () => {
    const input = "> ```css\n> #main-nav { color: red; }\n> ```\n> #quoted\n\n> ```css\n> #open-nav {}\noutside #after";
    const { cleanContent, hashtags } = extractHashtagsKeepLines(input);
    expect(cleanContent).toBe("> ```css\n> #main-nav { color: red; }\n> ```\n>\n\n> ```css\n> #open-nav {}\noutside");
    expect(hashtags).toEqual(["quoted", "after"]);
  });

  it("a fence in a list inside a blockquote", () => {
    const input = "> - ```js\n>   #private = 1\n>   ```\n> - item #tagged";
    const { cleanContent, hashtags } = extractHashtagsKeepLines(input);
    expect(cleanContent).toBe("> - ```js\n>   #private = 1\n>   ```\n> - item");
    expect(hashtags).toEqual(["tagged"]);
  });

  it("an ordered-list fence (1. and 1))", () => {
    for (const marker of ["1.", "2)"]) {
      const { hashtags } = extractHashtagsKeepLines(`${marker} \`\`\`\n   #define X\n   \`\`\`\nnext #ok`);
      expect(hashtags).toEqual(["ok"]);
    }
  });

  it("a same-line triple-backtick span is not a fence", () => {
    for (const extract of BOTH) {
      const { cleanContent, hashtags } = extract("use ```x``` here #after\nand #more");
      expect(hashtags).toEqual(["after", "more"]);
      expect(cleanContent.startsWith("use ```x``` here")).toBe(true);
    }
  });

  it("a closer needs the same character, at least the opener's length, and nothing after it", () => {
    const input = "````\n```\n~~~~\n```` trailing\n#still-code\n````\n#out";
    const { cleanContent, hashtags } = extractHashtagsKeepLines(input);
    expect(cleanContent).toBe("````\n```\n~~~~\n```` trailing\n#still-code\n````");
    expect(hashtags).toEqual(["out"]);
  });

  it("measures a tab-indented fenced line in columns (tab stops of 4), so it stays inside the item's fence", () => {
    const input = "- ~~~css\n\t#main-nav {}\n  ~~~\n#after";
    for (const extract of BOTH) expect(extract(input).hashtags).toEqual(["after"]);
    expect(extractHashtagsKeepLines(input).cleanContent).toBe("- ~~~css\n\t#main-nav {}\n  ~~~");
    // A tab after the marker puts the item's content at column 4.
    expect(extractHashtagsKeepLines("-\t```\n    #code\n  #out").hashtags).toEqual(["out"]);
    // Tab stops count from the start of the line: after "> -" (column 3) a tab reaches column 4.
    expect(extractHashtagsKeepLines("> -\t```\n>  \t#code\n> #out").hashtags).toEqual(["out"]);
  });

  it("a fence opened on a list item's continuation line ends with that item", () => {
    for (const extract of BOTH) {
      expect(extract("- note\n  ~~~css\n  #main-nav {}\n- more #after").hashtags).toEqual(["after"]);
      expect(extract("1. step\n   ```bash\n   #comment\n\n   still #code\n2. next #tag").hashtags).toEqual(["tag"]);
      expect(extract("- a\n  - b\n    ```\n    #code\n  - c #nested\n#top").hashtags).toEqual(["nested", "top"]);
      expect(extract("> - note\n>   ~~~\n>   #code\n> - more #after").hashtags).toEqual(["after"]);
    }
    // Inside the item the fence still holds, across blank lines too.
    expect(extractHashtagsKeepLines("- note\n  ~~~\n  #a\n\n  #b\n  ~~~\n  #c").hashtags).toEqual(["c"]);
  });

  it("an unindented fence after a list is not bounded by the list", () => {
    for (const extract of BOTH) expect(extract("- note\n```\n#a\n- #b\n```\n#c").hashtags).toEqual(["c"]);
  });

  it("a lone \\r ends a line like \\n and \\r\\n do", () => {
    for (const nl of ["\n", "\r\n", "\r"]) {
      const { cleanContent, hashtags } = extractHashtagsKeepLines(`a #x${nl}\`\`\`${nl}#code${nl}\`\`\`${nl}b`);
      expect(hashtags).toEqual(["x"]);
      expect(cleanContent).toBe("a\n```\n#code\n```\nb");
    }
  });

  // Expected structure checked against commonmark.js 0.31 (the CommonMark reference parser).
  it("a tab after > is one column of marker space plus indentation inside the quote", () => {
    // CommonMark: `#include <x>` is fenced code in the list item (`>` + tab = column 2 in the quote).
    const input = "> - item\n>   ~~~\n>\t#include <x>\n>   ~~~\n#out";
    for (const extract of BOTH) expect(extract(input).hashtags).toEqual(["out"]);
    expect(extractHashtagsKeepLines(input).cleanContent).toBe(input.slice(0, -"\n#out".length));
    // The same at every depth: nested quotes, and a tab-indented opener and closer.
    for (const extract of BOTH) {
      expect(extract(">\t>\t~~~\n>\t>\t#a\n> >  ~~~\n#b").hashtags).toEqual(["b"]);
      expect(extract("> - item\n>\t  ~~~\n>\t  #a\n>\t  ~~~\n> - #b").hashtags).toEqual(["b"]);
      // A line indented less than the item (`>\t` reaches only column 2 of 4) still ends it.
      expect(extract("> 1.  x\n>     ~~~\n>\t#c\n#d").hashtags).toEqual(["c", "d"]);
    }
  });

  it("a closing fence indented 4 or more columns past its container is code, not a closer", () => {
    for (const extract of BOTH) {
      expect(extract("```\n    ```\n#in\n```\n#out").hashtags).toEqual(["out"]);
      expect(extract("```\n\t```\n#in\n```\n#out").hashtags).toEqual(["out"]);
      expect(extract("```\n   ```\n#out").hashtags).toEqual(["out"]);
      expect(extract("- ```\n      ```\n  #in\n  ```\n#out").hashtags).toEqual(["out"]);
      expect(extract("- ```\n     ```\n  #out").hashtags).toEqual(["out"]);
      expect(extract(">  ```\n>      ```\n> #in\n> ```\n> #out").hashtags).toEqual(["out"]);
    }
    expect(extractHashtagsKeepLines("```\n    ```\n#in\n```\n#out").cleanContent).toBe("```\n    ```\n#in\n```");
  });

  it("an unclosed fence runs to the end (capture too)", () => {
    for (const extract of BOTH) {
      expect(extract("intro #a\n```\n#define X 1\n#more").hashtags).toEqual(["a"]);
    }
  });
});

describe("hashtag boundaries: nothing a person typed is mangled", () => {
  it("never extracts from a Markdown link destination or reference definition", () => {
    for (const extract of BOTH) {
      const { cleanContent, hashtags } = extract("[intro](#getting-started) ![i](#img) #docs\n[x]: #anchor\n  > [y]:  #anchor-two");
      expect(hashtags).toEqual(["docs"]);
      expect(cleanContent).toContain("[intro](#getting-started)");
      expect(cleanContent).toContain("![i](#img)");
      expect(cleanContent).toContain("[x]: #anchor");
      expect(cleanContent).toContain("#anchor-two");
    }
  });

  it("does not start a hashtag after URL-ish characters", () => {
    const input = "https://a.example/p-#getting-started x?#a y=#b z.#c :#d %#e +#f ~#g @#h /#i &#j `#k`";
    for (const extract of BOTH) {
      const { cleanContent, hashtags } = extract(input);
      expect(cleanContent).toBe(input);
      expect(hashtags).toEqual([]);
    }
  });

  it("starts after whitespace, ( [ { \" ' , ! * and Unicode punctuation", () => {
    const { cleanContent, hashtags } = extractHashtags("(#a) [#b] {#c} \"#d\" '#e' ,#f ; #g !#h *#i* 「#j」 “#k” 、#l #m");
    expect(hashtags).toEqual(["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m"]);
    expect(cleanContent).toBe("() [] {} \"\" '' , ; ! ** 「」 “” 、");
  });

  it("does not start after a ; glued to the #: a URL parameter or an entity's tail, not prose", () => {
    for (const extract of BOTH) {
      for (const input of ["https://example.com/a;#setup", "x;#setup", "&amp;#setup"]) {
        expect(extract(input)).toEqual({ cleanContent: input, hashtags: [] });
      }
    }
  });

  it("never extracts a link destination after whitespace, on the next line, or inside a container", () => {
    for (const extract of BOTH) {
      for (const input of [
        "[intro]( #setup )",
        "[intro](\n  #setup)",
        "[intro]:\n  #setup",
        "[intro]:\r\n#setup",
        "- [intro]: #setup",
        "  1. > [intro]: #setup",
        "> - [intro]:\n>   #setup",
      ]) {
        expect(extract(input).hashtags, JSON.stringify(input)).toEqual([]);
      }
    }
  });

  it("a reference definition's label may hold backslash-escaped brackets", () => {
    for (const extract of BOTH) {
      for (const input of ["- [a\\]b]: #setup", "[a\\[b]: #setup", "[a\\\\\\]b]: #setup", "> [\\]]:\n> #setup", "[a\\\\]: #setup"]) {
        expect(extract(input).hashtags, JSON.stringify(input)).toEqual([]);
        expect(extractHashtagsKeepLines(input).cleanContent).toBe(input);
      }
      // An escaped backslash does not escape the bracket after it: `[a\\]` is the label, and
      // `b]:` after it makes this no definition at all.
      expect(extract("[a\\\\]b]: #setup").hashtags).toEqual(["setup"]);
      // An escaped closing bracket does not end the label.
      expect(extract("[a\\]: #setup").hashtags).toEqual(["setup"]);
    }
  });

  it("never extracts anything inside an inline link destination, whatever precedes the #", () => {
    for (const extract of BOTH) {
      for (const input of [
        "[a](https://e/a,#setup)",
        "[a](https://e/a!#setup 'title')",
        "[a](x(y),#z)",
        "[a](<x y,#z>)",
        "[a](<x\\>,#z>)",
        "[a](\n  x,#z)",
        "> [a](\n> x,#z)",
        "![i](a*#b)",
      ]) {
        expect(extract(input).hashtags, JSON.stringify(input)).toEqual([]);
        expect(extractHashtagsKeepLines(input).cleanContent).toBe(input);
      }
      // What follows the destination is text again.
      expect(extract("[a](x(y),#z) ,#w").hashtags).toEqual(["w"]);
      expect(extract("[a](<x>) [b](y) ,#w").hashtags).toEqual(["w"]);
      expect(extract("[a](<x\n,#w>)").hashtags).toEqual(["w"]); // a <...> destination cannot span lines
    }
    expect(hashtagAt("[a](https://e/a,#setup)", 16)).toBeNull();
    expect(hashtagAt("[a](x) ,#w", 8)).toEqual({ tag: "w", end: 10 });
  });

  it("still extracts a hashtag that only sits near link syntax", () => {
    for (const extract of BOTH) {
      expect(extract("[x] ( #a").hashtags).toEqual(["a"]);
      expect(extract("see [docs](url) #b").hashtags).toEqual(["b"]);
      expect(extract("a-[x]: #c").hashtags).toEqual(["c"]);
      expect(extract("[x]:\n\n#d").hashtags).toEqual(["d"]);
      expect(extract("note: #e").hashtags).toEqual(["e"]);
    }
  });

  it("a match followed by a Unicode letter, number or mark is not a hashtag", () => {
    for (const extract of BOTH) {
      const { cleanContent, hashtags } = extract("note #co-opération #café #a-é #naïve #x́ #ok");
      expect(cleanContent).toBe("note #co-opération #café #a-é #naïve #x́");
      expect(hashtags).toEqual(["ok"]);
    }
  });

  it("a match followed by : and a word character is not a hashtag", () => {
    for (const extract of BOTH) {
      const { cleanContent, hashtags } = extract("note #status:canonical #kind:é #end: done");
      expect(cleanContent).toBe("note #status:canonical #kind:é : done");
      expect(hashtags).toEqual(["end"]);
    }
  });

  it("hashtagAt is the one per-position test", () => {
    expect(hashtagAt("a #Motion-Idea.", 2)).toEqual({ tag: "motion-idea", end: 14 });
    expect(hashtagAt("a #298", 2)).toBeNull();
    expect(hashtagAt("a#b", 1)).toBeNull();
    expect(hashtagAt("#café", 0)).toBeNull();
    expect(hashtagAt("#owed-to-me", 0)).toBeNull();
    expect(hashtagAt("x", 0)).toBeNull();
  });
});

describe("tag limits (validInputTags)", () => {
  it("lifts at most MAX_INPUT_TAGS distinct hashtags; the rest stay in the content as written", () => {
    const input = Array.from({ length: MAX_INPUT_TAGS + 1 }, (_, i) => `#release-${i}`).join(" ");
    for (const extract of BOTH) {
      const { cleanContent, hashtags } = extract(input);
      expect(hashtags).toHaveLength(MAX_INPUT_TAGS);
      expect(validInputTags(hashtags)).toBe(true);
      expect(cleanContent).toBe(`#release-${MAX_INPUT_TAGS}`);
    }
  });

  it("dedupes before counting: a repeated hashtag takes one slot and is lifted everywhere", () => {
    const input = "#a ".repeat(100) + Array.from({ length: MAX_INPUT_TAGS - 1 }, (_, i) => `#t${i}`).join(" ") + " #over";
    const { cleanContent, hashtags } = extractHashtags(input);
    expect(hashtags).toHaveLength(MAX_INPUT_TAGS);
    expect(cleanContent).toBe("#over");
  });

  it("counts the person's existing tags, not Worker-owned ones, and a held tag takes no new slot", () => {
    const existing = [...Array.from({ length: MAX_INPUT_TAGS - 1 }, (_, i) => `t${i}`), "kind:semantic", "rolled-up"];
    const { cleanContent, hashtags } = extractHashtagsKeepLines("#t3 #new #newer", { existingTags: existing });
    expect(hashtags).toEqual(["t3", "new"]);
    expect(cleanContent).toBe("#newer");
  });

  it("a tag longer than MAX_INPUT_TAG_CHARS stays in the content", () => {
    const fits = "a".repeat(MAX_INPUT_TAG_CHARS);
    const tooLong = "b-".repeat(MAX_INPUT_TAG_CHARS / 2) + "b";
    const { cleanContent, hashtags } = extractHashtags(`#${fits} #${tooLong}`);
    expect(hashtags).toEqual([fits]);
    expect(cleanContent).toBe(`#${tooLong}`);
  });

  it("capture merges hashtags with explicit tags within the limit", () => {
    const explicit = Array.from({ length: MAX_INPUT_TAGS - 1 }, (_, i) => `t${i}`);
    const { content, tags } = normalizeCaptureInput("note #t0 #one #two", explicit);
    expect(tags).toHaveLength(MAX_INPUT_TAGS);
    expect(validInputTags(tags)).toBe(true);
    expect(tags.slice(-1)).toEqual(["one"]);
    expect(content).toBe("note #two");
  });
});

describe("linear time on 128 KB adversarial input", () => {
  const N = 128 * 1024;
  const CASES: Record<string, (N: number) => string> = {
    "long internal space run": N => "a" + " ".repeat(N - 3) + "b\n",
    "long internal tab run": N => "a" + "\t".repeat(N - 3) + "b\n",
    "spaces before a reference definition's #": N => "[a]:" + " ".repeat(N - 10) + "#x",
    "many #": N => "#".repeat(N),
    "many '# '": N => "# ".repeat(N / 2),
    "long #a-a-a chain": N => "#a" + "-a".repeat(N / 2 - 1),
    "long #a-a-a chain ending in a letter": N => "#a" + "-a".repeat(N / 2 - 2) + "é",
    "long - run": N => "#a" + "-".repeat(N - 2),
    "many distinct tags": N => Array.from({ length: N / 9 }, (_, i) => `#t${i}x`).join(" "),
    "long backtick run": N => "`".repeat(N),
    "long tilde run": N => "~".repeat(N),
    "many fence lines": N => "```\n".repeat(N / 4),
    "many list fence lines": N => "- ```\n".repeat(N / 6),
    "long > run": N => ">".repeat(N - 4) + "```",
    "many ]: #": N => "]: #".repeat(N / 4),
    "many ](#": N => "](#a".repeat(N / 4),
    "many [": N => "[".repeat(N / 2) + "]: #x",
    "many #a:": N => "#a:".repeat(N / 3),
    "newlines only": N => "\n".repeat(N),
    "many '#a\\n' lines": N => "#a\n".repeat(N / 3),
    "many '#a\\r' lines": N => "#a\r".repeat(N / 3),
    "many '#a\\r\\n' lines": N => "#a\r\n".repeat(N / 4),
    "lone \\r lines, one \\n and one # at the end": N => "x\r".repeat(N / 2 - 4) + "\n#a",
    "many lines without #, one at the end": N => "x\n".repeat(N / 2 - 2) + "#a",
    "many list continuation lines": N => "- x\n  #a\n".repeat(N / 10),
    "deep list nesting": N => "- ".repeat(N / 2 - 4) + "```",
    "many tab-indented lines": N => "\t#a \t b\n".repeat(N / 8),
    "many '[a]:' lines with next-line #": N => "[a]:\n#b\n".repeat(N / 8),
    "many '[a]( #' links": N => "[a]( #b ".repeat(N / 8),
    "many '> ' quote lines": N => "> #a\n".repeat(N / 5),
    "many '>\\t' quote lines": N => ">\t#a\n".repeat(N / 5),
    "many tab-quoted list fences": N => "> - x\n>   ~~~\n>\t#a\n>   ~~~\n".repeat(N / 28),
    "many over-indented closers in one fence": N => "```\n" + "    ```\n".repeat(N / 8 - 1),
    "many '](' with no space": N => "](".repeat(N / 2 - 2) + ",#a",
    "many '](' then ',#a' each": N => "[a](b,#c)".repeat(N / 9),
    "many '](<' then ',#a' each": N => "](<,#a".repeat(N / 6),
    "many '](<' with no '>'": N => "](<".repeat(N / 3 - 1) + ",#a",
    "alternating '](<x>' and '](a', ',#a' each": N => "](<x>,#a](a,#a".repeat(N / 14),
    "one long '<...>' destination full of ',#a'": N => "](<" + " ,#a".repeat(N / 4 - 1) + ">",
    "many '](' ending lines": N => "x](\n,#a ".repeat(N / 9),
    "many escaped ']' in a label": N => "[" + "\\]".repeat(N / 2 - 4) + "]: #x",
    "many '\\]: #' candidates": N => "\\]: #a ".repeat(N / 7),
    "many escaped-label definitions": N => "[a\\]b]: #c\n".repeat(N / 12),
  };

  // Measures growth, not speed: CI runs this under coverage on shared runners, where
  // absolute times swing several-fold. Linear work grows ~4x from a quarter of the
  // input to all of it; the quadratic hard-break regex this guards against grew ~16x.
  const best = (extract: (s: string) => unknown, input: string) => {
    let min = Infinity;
    for (let i = 0; i < 5; i++) {
      const t = performance.now();
      extract(input);
      min = Math.min(min, performance.now() - t);
    }
    return min;
  };

  it.each(Object.entries(CASES))("%s", (_name, make) => {
    const small = make(N / 4);
    const large = make(N);
    expect(large.length).toBeLessThanOrEqual(N);
    for (const extract of BOTH) {
      extract(large);
      const tSmall = best(extract, small);
      const tLarge = best(extract, large);
      // Too fast to measure a ratio reliably is fine; otherwise growth must stay well
      // under quadratic (16x).
      if (tLarge >= 20) expect(tLarge / Math.max(tSmall, 0.5)).toBeLessThan(9);
      expect(tLarge).toBeLessThan(2000);
    }
  });
});
