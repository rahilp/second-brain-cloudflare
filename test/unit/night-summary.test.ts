/**
 * The nightly KV recorder GET /stats/night reads back from. Isolated from the
 * scheduled() wiring (test/integration/stats-night.test.ts covers that end to
 * end) so its own contract, one full record, one put, never throws, is
 * pinned directly.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { recordNightSummary, readNightSummary, nightSummaryKey } from "../../src/runtime/night-summary";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("recordNightSummary", () => {
  it("writes one full record under night:<workspaceId>", async () => {
    const kv = makeMemoryKV();
    const env = makeTestEnv(undefined, { OAUTH_KV: kv });
    const before = Date.now();

    await recordNightSummary(env, "ws-a", {
      linksInferred: 3, insightsProposed: 0, digestsWritten: 1, claimsFlagged: 5, whenJudged: 0, whenExtracted: 0, whenSkipped: 0,
    });

    const raw = await kv.get(nightSummaryKey("ws-a"));
    expect(raw).not.toBeNull();
    const record = JSON.parse(raw as string);
    expect(record).toMatchObject({ linksInferred: 3, insightsProposed: 0, digestsWritten: 1, claimsFlagged: 5 });
    expect(record.ranAt).toBeGreaterThanOrEqual(before);
  });

  it("keys each workspace's record separately", async () => {
    const kv = makeMemoryKV();
    const env = makeTestEnv(undefined, { OAUTH_KV: kv });

    await recordNightSummary(env, "ws-a", { linksInferred: 1, insightsProposed: 0, digestsWritten: 0, claimsFlagged: 0, whenJudged: 0, whenExtracted: 0, whenSkipped: 0 });
    await recordNightSummary(env, "ws-b", { linksInferred: 9, insightsProposed: 0, digestsWritten: 0, claimsFlagged: 0, whenJudged: 0, whenExtracted: 0, whenSkipped: 0 });

    expect(await readNightSummary(env, "ws-a")).toMatchObject({ linksInferred: 1 });
    expect(await readNightSummary(env, "ws-b")).toMatchObject({ linksInferred: 9 });
  });

  it("swallows a failing put and logs nothing sensitive", async () => {
    const workspaceId = "ws-night-summary-redacted-id";
    const failure = new Error("kv-write-redacted-detail");
    const put = vi.fn().mockRejectedValue(failure);
    const env = makeTestEnv(undefined, {
      OAUTH_KV: { get: vi.fn().mockResolvedValue(null), put, delete: vi.fn(), list: vi.fn() } as any,
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(recordNightSummary(env, workspaceId, {
        linksInferred: 1, insightsProposed: 0, digestsWritten: 0, claimsFlagged: 0, whenJudged: 0, whenExtracted: 0, whenSkipped: 0,
      })).resolves.toBeUndefined();

      expect(put).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalled();
      expect(loggedText(errorSpy)).not.toContain(workspaceId);
      expect(loggedText(errorSpy)).not.toContain(nightSummaryKey(workspaceId));
      expect(loggedText(errorSpy)).not.toContain(failure.message);
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("readNightSummary", () => {
  it("returns null when nothing was ever recorded", async () => {
    const kv = makeMemoryKV();
    const env = makeTestEnv(undefined, { OAUTH_KV: kv });
    expect(await readNightSummary(env, "ws-a")).toBeNull();
  });

  it("swallows a failing get, returns null, and logs nothing sensitive", async () => {
    const workspaceId = "ws-night-summary-redacted-id";
    const failure = new Error("kv-read-redacted-detail");
    const get = vi.fn().mockRejectedValue(failure);
    const env = makeTestEnv(undefined, {
      OAUTH_KV: { get, put: vi.fn(), delete: vi.fn(), list: vi.fn() } as any,
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await readNightSummary(env, workspaceId)).toBeNull();
      expect(get).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalled();
      expect(loggedText(errorSpy)).not.toContain(workspaceId);
      expect(loggedText(errorSpy)).not.toContain(nightSummaryKey(workspaceId));
      expect(loggedText(errorSpy)).not.toContain(failure.message);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("returns null for unparseable stored JSON rather than throwing", async () => {
    const workspaceId = "ws-night-summary-redacted-id";
    const raw = "not-json-redacted-payload";
    const get = vi.fn().mockResolvedValue(raw);
    const env = makeTestEnv(undefined, {
      OAUTH_KV: { get, put: vi.fn(), delete: vi.fn(), list: vi.fn() } as any,
    });
    let parseError = "";
    try {
      JSON.parse(raw);
    } catch (e) {
      parseError = e instanceof Error ? e.message : String(e);
    }
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await readNightSummary(env, workspaceId)).toBeNull();
      expect(get).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalled();
      expect(parseError).not.toBe("");
      const logged = loggedText(errorSpy);
      expect(logged).not.toContain(workspaceId);
      expect(logged).not.toContain(nightSummaryKey(workspaceId));
      expect(logged).not.toContain(parseError);
      expect(logged).not.toContain(raw);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("returns a valid record unchanged", async () => {
    const raw = JSON.stringify({
      ranAt: 1_700_000_000_000,
      linksInferred: 3,
      insightsProposed: 0,
      digestsWritten: 1,
      claimsFlagged: 5,
      whenJudged: 2,
      whenExtracted: 1,
      whenSkipped: 0,
    });
    const get = vi.fn().mockResolvedValue(raw);
    const env = kvEnv(get);

    expect(await readNightSummary(env, "ws-a")).toEqual({
      ranAt: 1_700_000_000_000,
      linksInferred: 3,
      insightsProposed: 0,
      digestsWritten: 1,
      claimsFlagged: 5,
      whenJudged: 2,
      whenExtracted: 1,
      whenSkipped: 0,
    });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("defaults absent counts to 0", async () => {
    const env = kvEnv(vi.fn().mockResolvedValue(JSON.stringify({
      ranAt: 1_700_000_000_000,
      linksInferred: 4,
      insightsProposed: 0,
      digestsWritten: 2,
      claimsFlagged: 7,
    })));

    expect(await readNightSummary(env, "ws-a")).toEqual({
      ranAt: 1_700_000_000_000,
      linksInferred: 4,
      insightsProposed: 0,
      digestsWritten: 2,
      claimsFlagged: 7,
      whenJudged: 0,
      whenExtracted: 0,
      whenSkipped: 0,
    });
  });

  it("returns null when a present count is not a nonnegative integer", async () => {
    const fields = [
      "linksInferred",
      "insightsProposed",
      "digestsWritten",
      "claimsFlagged",
      "whenJudged",
      "whenExtracted",
      "whenSkipped",
    ] as const;
    const malformed = ["\"bad\"", "-1", "1.5", "1e309", "-1e309", "null", "true"] as const;

    for (const field of fields) {
      for (const value of malformed) {
        const env = kvEnv(vi.fn().mockResolvedValue(recordJson({ [field]: value })));
        expect(await readNightSummary(env, "ws-a"), `${field}=${value}`).toBeNull();
      }
    }
  });

  it("returns null when ranAt is not a finite number", async () => {
    for (const ranAt of ["\"1700000000000\"", "null", "true", "1e309", "-1e309"]) {
      const env = kvEnv(vi.fn().mockResolvedValue(recordJson({ ranAt })));
      expect(await readNightSummary(env, "ws-a"), `ranAt=${ranAt}`).toBeNull();
    }

    const missing = kvEnv(vi.fn().mockResolvedValue(recordJson({ ranAt: null })));
    expect(await readNightSummary(missing, "ws-a")).toBeNull();
  });
});

function kvEnv(get: ReturnType<typeof vi.fn>) {
  return makeTestEnv(undefined, {
    OAUTH_KV: { get, put: vi.fn(), delete: vi.fn(), list: vi.fn() } as any,
  });
}

/** Build one stored record. Count and ranAt overrides are raw JSON tokens. */
function recordJson(overrides: Record<string, string | null> = {}): string {
  const fields: Record<string, string> = {
    ranAt: "1700000000000",
    linksInferred: "1",
    insightsProposed: "2",
    digestsWritten: "3",
    claimsFlagged: "4",
    whenJudged: "5",
    whenExtracted: "6",
    whenSkipped: "7",
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) delete fields[key];
    else fields[key] = value;
  }
  return `{${Object.entries(fields).map(([key, value]) => `"${key}":${value}`).join(",")}}`;
}

function loggedText(spy: { mock: { calls: unknown[][] } }): string {
  return spy.mock.calls.map(args => args.map(formatLogArg).join(" ")).join("\n");
}

function formatLogArg(arg: unknown): string {
  if (typeof arg === "string") return arg;
  if (arg instanceof Error) return `${arg.name} ${arg.message} ${arg.stack ?? ""}`;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}
