/**
 * The OpenCode plugin's lifecycle, driven through the same callbacks OpenCode
 * calls. No child process and no network: runRecall/runCapture are injected.
 *
 * The bridge scripts get their own process-level contract test; this file is
 * about the OpenCode-specific decisions — inject once, re-inject after
 * compaction, skip child sessions, cancel a pending idle capture, and flush on
 * end signals.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanTemp } from "../helpers/tmp";
import {
  createPlugin,
  readConfig,
  nodeBin,
  extractUserTurns,
  digestTurns,
  parseJsonc,
} from "../../integrations/opencode-plugin/index.js";

const PROJECT = "/tmp/second-brain-opencode-project";

afterEach(cleanTemp);

function eventStream() {
  const queue: any[] = [];
  let waiting: ((value: IteratorResult<any>) => void) | null = null;
  let ended = false;
  return {
    push(event: any) {
      if (ended) return;
      if (waiting) {
        const resolve = waiting;
        waiting = null;
        resolve({ value: event, done: false });
      } else queue.push(event);
    },
    end() {
      ended = true;
      if (waiting) {
        const resolve = waiting;
        waiting = null;
        resolve({ value: undefined, done: true });
      }
    },
    [Symbol.asyncIterator]() {
      return {
        next: () => {
          if (queue.length)
            return Promise.resolve({ value: queue.shift(), done: false });
          if (ended) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve) => {
            waiting = resolve;
          });
        },
        return: () => {
          ended = true;
          return Promise.resolve({ value: undefined, done: true });
        },
      };
    },
  };
}

interface FakeCtxOptions {
  parentID?: string | null;
  messages?: any[];
  contextFails?: boolean;
}

function makeCtx(options: FakeCtxOptions = {}) {
  const hooks = new Map<string, (event: any) => any>();
  const registrations: any[] = [];
  const stream = eventStream();
  let subscribeSignal: AbortSignal | undefined;
  const ctx: any = {
    options: {},
    location: { directory: PROJECT },
    session: {
      hook: vi.fn(async (name: string, callback: (event: any) => any) => {
        hooks.set(name, callback);
        const registration = { dispose: vi.fn(async () => {}) };
        registrations.push(registration);
        return registration;
      }),
      get: vi.fn(async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        parentID: options.parentID ?? null,
        location: { directory: PROJECT },
      })),
      context: vi.fn(async () => {
        if (options.contextFails) throw new Error("session is gone");
        return { data: options.messages ?? [] };
      }),
    },
    event: {
      subscribe: vi.fn(({ signal }: { signal?: AbortSignal }) => {
        subscribeSignal = signal;
        signal?.addEventListener("abort", () => stream.end(), { once: true });
        return stream;
      }),
    },
  };
  return {
    ctx,
    hooks,
    registrations,
    stream,
    get signal() {
      return subscribeSignal;
    },
  };
}

function recallOk(
  text = "[Second Brain] Context recalled\n----- second brain notes (begin) -----\n1. a thing\n----- second brain notes (end) -----\n",
) {
  return vi.fn(async (_payload: any) => ({ ok: true, text }));
}

function captureOk(sent = true) {
  return vi.fn(async (_payload: any) => ({ ok: true, result: { sent } }));
}

async function boot(
  deps: {
    runRecall?: any;
    runCapture?: any;
    options?: any;
    fake?: FakeCtxOptions;
    maxSessions?: number;
  } = {},
) {
  const fake = makeCtx(deps.fake);
  fake.ctx.options = deps.options ?? {};
  const plugin = createPlugin({
    runRecall: deps.runRecall ?? recallOk(),
    runCapture: deps.runCapture ?? captureOk(),
    maxSessions: deps.maxSessions,
  });
  const cleanup = await plugin.setup(fake.ctx);
  await vi.waitFor(() => expect(fake.ctx.event.subscribe).toHaveBeenCalled());
  return { ...fake, cleanup };
}

function contextEvent(sessionID: string, system: any[] = []) {
  return { sessionID, system, messages: [], tools: {}, options: {} };
}

describe("readConfig", () => {
  it("merges the plugin file, OpenCode options and environment, validating every value", () => {
    const cfg = readConfig(
      { captureIdleSeconds: 30, workspace: "company" },
      { captureEveryNTurns: 4, capture: false, recallTimeoutMs: 999999 },
      {
        SECOND_BRAIN_OPENCODE_CAPTURE: "true",
        SECOND_BRAIN_OPENCODE_RECALL_TIMEOUT_MS: "8000",
      } as any,
    );
    expect(cfg.capture).toBe(true); // env wins over file
    expect(cfg.captureEveryNTurns).toBe(4); // file
    expect(cfg.captureIdleSeconds).toBe(30); // options
    expect(cfg.recallTimeoutMs).toBe(8000); // env, out-of-range option ignored
    expect(cfg.workspace).toBe("company");
    expect(cfg.captureSubagents).toBe(false);
  });

  it("takes an absolute node from the file, with SECOND_BRAIN_NODE winning", () => {
    expect(readConfig({}, {}, {} as any).node).toBeUndefined();
    expect(readConfig({}, { node: "/rt/bin/node" }, {} as any).node).toBe("/rt/bin/node");
    expect(readConfig({}, { node: "/rt/bin/node" }, { SECOND_BRAIN_NODE: "/env/node" } as any).node).toBe("/env/node");
    expect(readConfig({}, { node: 42 }, {} as any).node).toBeUndefined();
  });

  it("falls back to safe defaults for malformed values", () => {
    const cfg = readConfig(
      { captureIdleSeconds: -1, recallTimeoutMs: "soon", workspace: "team" },
      {},
      {} as any,
    );
    expect(cfg.captureIdleSeconds).toBe(90);
    expect(cfg.recallTimeoutMs).toBe(3000);
    expect(cfg.workspace).toBeUndefined();
  });

  it("reads ~/.config/opencode/second-brain.jsonc, comments and all", () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-opencode-config-"));
    writeFileSync(
      join(dir, "second-brain.jsonc"),
      `{
        // the quiet period, in seconds
        "captureIdleSeconds": 12,
        "workspace": "company",
      }`,
    );
    const previous = process.env.OPENCODE_CONFIG_DIR;
    process.env.OPENCODE_CONFIG_DIR = dir;
    try {
      const cfg = readConfig({}, undefined as any, {} as any);
      expect(cfg.captureIdleSeconds).toBe(12);
      expect(cfg.workspace).toBe("company");
    } finally {
      if (previous === undefined) delete process.env.OPENCODE_CONFIG_DIR;
      else process.env.OPENCODE_CONFIG_DIR = previous;
    }
  });

  it("warns on a malformed config file and falls back to defaults", () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-opencode-config-"));
    const file = join(dir, "second-brain.jsonc");
    writeFileSync(file, '{ "recall": false, oops }');
    const previous = process.env.OPENCODE_CONFIG_DIR;
    process.env.OPENCODE_CONFIG_DIR = dir;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const cfg = readConfig({}, undefined as any, {} as any);
      expect(cfg.recall).toBe(true); // the file's false must not apply
      expect(error).toHaveBeenCalledWith(expect.stringContaining(file));
      expect(error).toHaveBeenCalledWith(expect.stringContaining("using defaults"));
    } finally {
      error.mockRestore();
      if (previous === undefined) delete process.env.OPENCODE_CONFIG_DIR;
      else process.env.OPENCODE_CONFIG_DIR = previous;
    }
  });

  it("stays quiet when there is no config file", () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-opencode-config-"));
    const previous = process.env.OPENCODE_CONFIG_DIR;
    process.env.OPENCODE_CONFIG_DIR = dir;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const cfg = readConfig({}, undefined as any, {} as any);
      expect(cfg.recall).toBe(true);
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
      if (previous === undefined) delete process.env.OPENCODE_CONFIG_DIR;
      else process.env.OPENCODE_CONFIG_DIR = previous;
    }
  });
});

describe("nodeBin", () => {
  it("uses a configured node while it is executable, and PATH otherwise", () => {
    expect(nodeBin(process.execPath)).toBe(process.execPath);
    const missing = join(tmpdir(), "no-such-node-here");
    const fromPath = nodeBin(missing);
    expect(fromPath).not.toBe(missing);
    expect(nodeBin()).toBe(fromPath);
  });
});

describe("parseJsonc", () => {
  it("keeps URLs and braces inside strings while removing comments and trailing commas", () => {
    const parsed = JSON.parse(
      parseJsonc(`{
      // a comment
      "url": "https://example.com/a//b",
      "nested": { "x": 1, /* inline */ },
    }`),
    );
    expect(parsed).toEqual({
      url: "https://example.com/a//b",
      nested: { x: 1 },
    });
  });

  it("does not treat a comma inside a string as a trailing comma", () => {
    const parsed = JSON.parse(parseJsonc('{"a":"x,}","b":[1,2,],}'));
    expect(parsed).toEqual({ a: "x,}", b: [1, 2] });
  });
});

describe("extractUserTurns", () => {
  it("reads stored session messages and request-shaped compaction messages, dropping assistant text", () => {
    expect(
      extractUserTurns([
        { type: "user", text: "first" },
        { type: "assistant", content: [{ type: "text", text: "reply" }] },
        {
          role: "user",
          content: [
            { type: "text", text: "second" },
            { type: "tool", text: "tool output" },
          ],
        },
        { role: "assistant", content: [{ type: "text", text: "reply 2" }] },
      ]),
    ).toEqual(["first", "second"]);
  });
});

describe("the plugin", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("injects recall once per session, then again after compaction with source=compact", async () => {
    const runRecall = recallOk();
    const { hooks, stream, cleanup } = await boot({ runRecall });
    const context = hooks.get("context")!;

    const first = contextEvent("s1");
    await context(first);
    expect(first.system).toHaveLength(1);
    expect(first.system[0].text).toContain("[Second Brain] Context recalled");
    expect(runRecall).toHaveBeenCalledTimes(1);
    expect(runRecall.mock.calls[0][0]).toMatchObject({
      sessionId: "s1",
      source: "startup",
      cwd: PROJECT,
    });

    const second = contextEvent("s1");
    await context(second);
    expect(second.system).toHaveLength(0);
    expect(runRecall).toHaveBeenCalledTimes(1);

    stream.push({
      type: "session.compaction.ended",
      data: { sessionID: "s1" },
    });
    await vi.waitFor(() => expect(runRecall).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(1);
    const third = contextEvent("s1");
    await context(third);
    expect(runRecall).toHaveBeenCalledTimes(2);
    expect(runRecall.mock.calls[1][0]).toMatchObject({ source: "compact" });

    await cleanup();
  });

  it("uses session.created metadata to skip a child session without a session.get", async () => {
    const runRecall = recallOk();
    const { hooks, stream, cleanup, ctx } = await boot({ runRecall });
    stream.push({
      type: "session.created",
      data: {
        sessionID: "child-1",
        parentID: "parent-1",
        location: { directory: PROJECT },
      },
    });
    await vi.advanceTimersByTimeAsync(0);

    const event = contextEvent("child-1");
    await hooks.get("context")!(event);
    expect(runRecall).not.toHaveBeenCalled();
    expect(ctx.session.get).not.toHaveBeenCalled();
    await cleanup();
  });

  it("does not inject into a subagent session by default", async () => {
    const runRecall = recallOk();
    const { hooks, cleanup } = await boot({
      runRecall,
      fake: { parentID: "parent-1" },
    });
    const event = contextEvent("child-1");
    await hooks.get("context")!(event);
    expect(runRecall).not.toHaveBeenCalled();
    expect(event.system).toHaveLength(0);
    await cleanup();
  });

  it("injects into a subagent when recallSubagents is true", async () => {
    const runRecall = recallOk();
    const { hooks, cleanup } = await boot({
      runRecall,
      options: { recallSubagents: true },
      fake: { parentID: "parent-1" },
    });
    const event = contextEvent("child-1");
    await hooks.get("context")!(event);
    expect(runRecall).toHaveBeenCalledTimes(1);
    expect(event.system).toHaveLength(1);
    await cleanup();
  });

  it("does not cache a timed-out session lookup and backs off before retrying", async () => {
    const runRecall = recallOk();
    const { hooks, ctx, cleanup } = await boot({ runRecall });
    const context = hooks.get("context")!;
    ctx.session.get.mockReturnValue(new Promise(() => {}));

    // The lookup hits the two-second cap; the recall still runs with the
    // server-level directory, but that empty metadata must not be cached.
    const first = context(contextEvent("s1"));
    await vi.advanceTimersByTimeAsync(2000);
    await first;
    expect(ctx.session.get).toHaveBeenCalledTimes(1);
    expect(runRecall).toHaveBeenCalledTimes(1);

    // Within the cooldown another event returns immediately instead of paying
    // the timeout again. The metadata is still not cached.
    await context(contextEvent("s1"));
    expect(ctx.session.get).toHaveBeenCalledTimes(1);
    expect(runRecall).toHaveBeenCalledTimes(1);

    // After the cooldown the lookup is retried.
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    ctx.session.get.mockResolvedValue({
      id: "s1",
      parentID: null,
      location: { directory: PROJECT },
    });
    await context(contextEvent("s1"));
    expect(ctx.session.get).toHaveBeenCalledTimes(2);

    // A successful answer is cached; later context events do not ask again.
    await context(contextEvent("s1"));
    expect(ctx.session.get).toHaveBeenCalledTimes(2);

    await cleanup();
  });

  it("skips a capture while the session lookup is unavailable instead of guessing its project", async () => {
    const runCapture = captureOk(true);
    const { stream, ctx, cleanup } = await boot({
      runCapture,
      fake: { messages: [{ type: "user", text: "A turn that must not be filed under the server directory." }] },
    });
    ctx.session.get.mockReturnValue(new Promise(() => {}));

    stream.push({ type: "session.execution.interrupted", data: { sessionID: "s1", reason: "shutdown" } });
    // The first lookup times out, the capture forces one fresh lookup past the
    // cooldown, and that one times out too: nothing is captured.
    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.session.get).toHaveBeenCalledTimes(2);
    expect(runCapture).not.toHaveBeenCalled();
    await cleanup();
  });

  it("forces a fresh lookup for a capture inside the cooldown and honours its answer", async () => {
    const runCapture = captureOk(true);
    const runRecall = recallOk();
    const { hooks, stream, ctx, cleanup } = await boot({
      runCapture,
      runRecall,
      fake: { messages: [{ type: "user", text: "A turn from a subagent that must stay out of the brain." }] },
    });
    ctx.session.get.mockReturnValueOnce(new Promise(() => {}));
    const first = hooks.get("context")!(contextEvent("child-1"));
    await vi.advanceTimersByTimeAsync(2000);
    await first;

    // Inside the cooldown the capture still asks once, and learns it is a subagent.
    ctx.session.get.mockResolvedValue({ id: "child-1", parentID: "parent-1", location: { directory: PROJECT } });
    stream.push({ type: "session.execution.interrupted", data: { sessionID: "child-1", reason: "shutdown" } });
    await vi.waitFor(() => expect(ctx.session.get).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(0);
    expect(runCapture).not.toHaveBeenCalled();
    await cleanup();
  });

  it("survives a failed recall and does not retry it on every model call", async () => {
    const runRecall = vi.fn(async () => ({
      ok: false,
      stderr: "HTTP 401 token rejected",
    }));
    const warn = vi.fn();
    const fake = makeCtx();
    const plugin = createPlugin({ runRecall, runCapture: captureOk(), warn });
    const cleanup = await plugin.setup(fake.ctx);
    await vi.waitFor(() => expect(fake.ctx.event.subscribe).toHaveBeenCalled());

    const event = contextEvent("s1");
    await fake.hooks.get("context")!(event);
    expect(event.system).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("HTTP 401"));

    await fake.hooks.get("context")!(contextEvent("s1"));
    expect(runRecall).toHaveBeenCalledTimes(1);
    await cleanup();
  });

  it("does not report a dropped recall as injected, and retries after the cooldown", async () => {
    const runRecall = recallOk();
    const warn = vi.fn();
    const log = vi.fn();
    const fake = makeCtx();
    const plugin = createPlugin({ runRecall, runCapture: captureOk(), warn, log });
    const cleanup = await plugin.setup(fake.ctx);
    await vi.waitFor(() => expect(fake.ctx.event.subscribe).toHaveBeenCalled());

    // No system array: the block cannot be injected.
    const dropped = { sessionID: "s1", messages: [], tools: {}, options: {} };
    await fake.hooks.get("context")!(dropped);
    expect(runRecall).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("no system array"));
    expect(log.mock.calls.map(([message]) => message).join("\n")).not.toContain("recalled");

    // Within the cooldown, a context event does not retry.
    await fake.hooks.get("context")!(contextEvent("s1"));
    expect(runRecall).toHaveBeenCalledTimes(1);

    // After the cooldown, a well-shaped event retries and injects.
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 1);
    const retry = contextEvent("s1");
    await fake.hooks.get("context")!(retry);
    expect(runRecall).toHaveBeenCalledTimes(2);
    expect(runRecall.mock.calls[1][0]).toMatchObject({ source: "startup" });
    expect(retry.system).toHaveLength(1);
    expect(log.mock.calls.map(([message]) => message).join("\n")).toContain("recalled");
    await cleanup();
  });

  it("captures the user turns after the idle period, and a prompt cancels the timer", async () => {
    const runCapture = captureOk(true);
    const { hooks, stream, cleanup } = await boot({
      runCapture,
      fake: {
        messages: [
          {
            type: "user",
            text: "A first substantial user turn that says enough to be captured.",
          },
          { type: "assistant", content: [{ type: "text", text: "reply" }] },
          {
            type: "user",
            text: "A second substantial user turn, long enough for the threshold.",
          },
        ],
      },
    });

    await hooks.get("prompt")!({ sessionID: "s1", prompt: { text: "hi" } });
    stream.push({ type: "session.idle", data: { sessionID: "s1" } });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runCapture).not.toHaveBeenCalled();

    // The next prompt cancels the quiet timer; no capture follows.
    await hooks.get("prompt")!({ sessionID: "s1", prompt: { text: "again" } });
    await vi.advanceTimersByTimeAsync(90_000);
    expect(runCapture).not.toHaveBeenCalled();

    // A later idle starts a fresh timer, and this one is allowed to fire.
    stream.push({ type: "session.idle", data: { sessionID: "s1" } });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(90_000);
    await vi.waitFor(() => expect(runCapture).toHaveBeenCalledTimes(1));
    expect(runCapture.mock.calls[0][0].userTurns).toEqual([
      "A first substantial user turn that says enough to be captured.",
      "A second substantial user turn, long enough for the threshold.",
    ]);

    await cleanup();
  });

  it("captures immediately when an execution is interrupted", async () => {
    const runCapture = captureOk(true);
    const { stream, cleanup } = await boot({
      runCapture,
      fake: {
        messages: [
          {
            type: "user",
            text: "A substantial turn that should be saved when the run is interrupted.",
          },
        ],
      },
    });

    stream.push({
      type: "session.execution.interrupted",
      data: { sessionID: "s1", reason: "shutdown" },
    });
    await vi.waitFor(() => expect(runCapture).toHaveBeenCalledTimes(1));
    await cleanup();
  });

  it("does not spawn a second capture for an unchanged transcript", async () => {
    const runCapture = captureOk(true);
    const { stream, cleanup } = await boot({
      runCapture,
      fake: {
        messages: [
          {
            type: "user",
            text: "A substantial turn that should be saved exactly once per digest.",
          },
        ],
      },
    });

    stream.push({
      type: "session.execution.interrupted",
      data: { sessionID: "s1", reason: "inactivity" },
    });
    await vi.waitFor(() => expect(runCapture).toHaveBeenCalledTimes(1));
    stream.push({
      type: "session.execution.interrupted",
      data: { sessionID: "s1", reason: "shutdown" },
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(runCapture).toHaveBeenCalledTimes(1);
    await cleanup();
  });

  it("does not recapture the same snapshot when a session is deleted after the idle capture", async () => {
    const runCapture = captureOk(true);
    const { hooks, ctx, stream, cleanup } = await boot({
      runCapture,
      fake: {
        contextFails: false,
        messages: [
          { type: "user", text: "This turn should survive session deletion." },
        ],
      },
    });

    // A first capture stores the snapshot.
    await hooks.get("prompt")!({ sessionID: "s1", prompt: { text: "go" } });
    stream.push({ type: "session.idle", data: { sessionID: "s1" } });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(90_000);
    await vi.waitFor(() => expect(runCapture).toHaveBeenCalledTimes(1));

    // A deleted session's context may already be unreadable. The cached
    // snapshot is the fallback, and its digest stops a duplicate capture.
    ctx.session.context.mockRejectedValue(new Error("session is gone"));
    stream.push({ type: "session.deleted", data: { sessionID: "s1" } });
    await vi.advanceTimersByTimeAsync(1);
    await cleanup();
    expect(runCapture).toHaveBeenCalledTimes(1);
  });

  it("bounds per-session state on a long-lived server", async () => {
    const runCapture = captureOk(true);
    const { hooks, stream, cleanup } = await boot({
      runCapture,
      maxSessions: 1,
      options: { captureIdleSeconds: 1 },
      fake: {
        messages: [
          { type: "user", text: "This turn should survive session deletion." },
        ],
      },
    });

    // Capture s1; the local digest suppresses a repeat of the same turns.
    await hooks.get("prompt")!({ sessionID: "s1", prompt: { text: "go" } });
    stream.push({ type: "session.idle", data: { sessionID: "s1" } });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(runCapture).toHaveBeenCalledTimes(1));
    stream.push({ type: "session.idle", data: { sessionID: "s1" } });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(runCapture).toHaveBeenCalledTimes(1);

    // A second session evicts the first one's bookkeeping.
    await hooks.get("prompt")!({ sessionID: "s2", prompt: { text: "go" } });

    // s1 comes back; its digest is gone, so the same turns are captured again.
    await hooks.get("prompt")!({ sessionID: "s1", prompt: { text: "go" } });
    stream.push({ type: "session.idle", data: { sessionID: "s1" } });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(runCapture).toHaveBeenCalledTimes(2));

    expect(runCapture.mock.calls.map(([payload]) => payload.sessionId)).toEqual(
      ["s1", "s1"],
    );
    await cleanup();
  });

  it("captures cadence batches when captureEveryNTurns is set", async () => {
    const runCapture = captureOk(true);
    const { hooks, stream, cleanup } = await boot({
      runCapture,
      options: { captureEveryNTurns: 2 },
      fake: {
        messages: [
          {
            type: "user",
            text: "A first turn long enough to make a capture worthwhile.",
          },
        ],
      },
    });

    await hooks.get("prompt")!({ sessionID: "s1", prompt: { text: "one" } });
    stream.push({
      type: "session.execution.succeeded",
      data: { sessionID: "s1" },
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(runCapture).not.toHaveBeenCalled();

    await hooks.get("prompt")!({ sessionID: "s1", prompt: { text: "two" } });
    stream.push({
      type: "session.execution.succeeded",
      data: { sessionID: "s1" },
    });
    await vi.waitFor(() => expect(runCapture).toHaveBeenCalledTimes(1));
    await cleanup();
  });

  it.each([
    ["skipped", { ok: true, result: { sent: false, reason: "below-minimum" } }],
    ["failed", { ok: false, stderr: "HTTP 503" }],
  ])(
    "charges the cadence gate after a %s capture",
    async (_outcome: string, response: any) => {
      const runCapture = vi.fn(async () => response);
      const { hooks, stream, cleanup } = await boot({
        runCapture,
        options: { captureEveryNTurns: 2, captureIdleSeconds: 0 },
        fake: {
          messages: [
            { type: "user", text: "A turn that makes a capture worthwhile." },
          ],
        },
      });

      for (const prompt of ["one", "two"]) {
        await hooks.get("prompt")!({ sessionID: "s1", prompt: { text: prompt } });
        stream.push({
          type: "session.execution.succeeded",
          data: { sessionID: "s1" },
        });
        await vi.advanceTimersByTimeAsync(1);
      }
      await vi.waitFor(() => expect(runCapture).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(0);
      stream.push({
        type: "session.execution.succeeded",
        data: { sessionID: "s1" },
      });
      await vi.advanceTimersByTimeAsync(1);
      expect(runCapture).toHaveBeenCalledTimes(1);
      await cleanup();
    },
  );

  it("starts the quiet capture after a completed execution, not only session.idle", async () => {
    const runCapture = captureOk(true);
    const { hooks, stream, cleanup } = await boot({
      runCapture,
      fake: {
        messages: [
          {
            type: "user",
            text: "A substantial turn that should be captured after a completed execution.",
          },
        ],
      },
    });

    await hooks.get("prompt")!({ sessionID: "s1", prompt: { text: "go" } });
    stream.push({
      type: "session.execution.succeeded",
      data: { sessionID: "s1" },
    });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(90_000);
    await vi.waitFor(() => expect(runCapture).toHaveBeenCalledTimes(1));
    await cleanup();
  });

  it("starts the quiet capture after a failed execution", async () => {
    const runCapture = captureOk(true);
    const { hooks, stream, cleanup } = await boot({
      runCapture,
      fake: {
        messages: [
          {
            type: "user",
            text: "A substantial turn that should be kept when the execution fails.",
          },
        ],
      },
    });

    await hooks.get("prompt")!({ sessionID: "s1", prompt: { text: "go" } });
    stream.push({
      type: "session.execution.failed",
      data: { sessionID: "s1" },
    });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(90_000);
    await vi.waitFor(() => expect(runCapture).toHaveBeenCalledTimes(1));
    await cleanup();
  });

  it("flushes a pending quiet capture when the location shuts down", async () => {
    const runCapture = captureOk(true);
    const { hooks, stream, cleanup } = await boot({
      runCapture,
      fake: {
        messages: [
          {
            type: "user",
            text: "A substantial turn that should be flushed at shutdown.",
          },
        ],
      },
    });

    await hooks.get("prompt")!({ sessionID: "s1", prompt: { text: "go" } });
    stream.push({
      type: "session.execution.succeeded",
      data: { sessionID: "s1" },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(runCapture).not.toHaveBeenCalled();

    stream.push({ type: "location.shutdown", data: {} });
    await vi.waitFor(() => expect(runCapture).toHaveBeenCalledTimes(1));
    await cleanup();
  });

  it("disposes its hook registrations on cleanup", async () => {
    const { registrations, cleanup } = await boot();
    expect(registrations).toHaveLength(3);
    await cleanup();
    for (const registration of registrations) {
      expect(registration.dispose).toHaveBeenCalled();
    }
  });

  it("stops the event loop on cleanup", async () => {
    const { signal, cleanup } = await boot();
    expect(signal?.aborted).toBe(false);
    await cleanup();
    expect(signal?.aborted).toBe(true);
  });
});

describe("digestTurns", () => {
  it("is order-sensitive and stable", () => {
    expect(digestTurns(["a", "b"])).toBe(digestTurns(["a", "b"]));
    expect(digestTurns(["a", "b"])).not.toBe(digestTurns(["b", "a"]));
  });
});
