/** Filter pins: removing any of these hide checks must fail this file. */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(resolve(ROOT, path), "utf8");

describe("hidden retracted rows stay filtered on the leak paths", () => {
  it("pins the hops evidence-slot hide check", () => {
    expect(read("src/recall/search.ts")).toContain("if (asOf === undefined && isHiddenRetractedSystemEntry(rowTags, row.source)) continue;");
  });

  it("pins the insight-candidate hide check on both sides of the pair", () => {
    const src = read("src/insight/candidates.ts");
    expect(src).toContain('${visibleUnlessHiddenRetractedSql("a.")}');
    expect(src).toContain('${visibleUnlessHiddenRetractedSql("b.")}');
  });

  it("pins the MCP digest hide check", () => {
    expect(read("src/mcp/server.ts")).toContain("AND ${visibleUnlessHiddenRetractedSql()}");
  });
});
