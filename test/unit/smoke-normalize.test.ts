import { describe, expect, it } from "vitest";
import { normalize } from "../../scripts/smoke/normalize.mjs";

const origin = "http://127.0.0.1:8787";

describe("worker smoke normalize", () => {
  it("treats history replies that differ only by minute as the same", () => {
    const base = "History\n- v1 · 2026-12-30 17:50 UTC · edited · by Rahil via mcp · before";
    const head = "History\n- v1 · 2026-12-30 17:49 UTC · edited · by Rahil via mcp · before";
    expect(normalize(base, origin)).toBe(normalize(head, origin));
  });

  it("still masks ISO timestamps as <time>", () => {
    expect(normalize("2026-12-30T17:49:22.123Z", origin)).toBe("<time>");
  });

  it("keeps the static -05:00 offset in the tools/list example", () => {
    expect(normalize("2026-06-15T09:14:00-05:00", origin)).toContain("-05:00");
  });

  it("still distinguishes history replies with a different action", () => {
    const edited = "History\n- v1 · 2026-12-30 17:50 UTC · edited · by Rahil via mcp · before";
    const appended = "History\n- v1 · 2026-12-30 17:49 UTC · appended · by Rahil via mcp · before";
    expect(normalize(edited, origin)).not.toBe(normalize(appended, origin));
  });
});
