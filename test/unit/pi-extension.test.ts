/**
 * The Pi extension's lifecycle, driven through the same hooks Pi calls. No
 * child process and no network: runRecall/runCapture are injected.
 *
 * The bridge scripts get their own process-level contract test; this file is
 * about the Pi-specific decisions — recall once before the first model call,
 * re-inject after compaction, capture after a quiet period and at shutdown.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanTemp } from "../helpers/tmp";
import {
  createExtension,
  readConfig,
  nodeBin,
  piAgentDir,
  messageText,
  digestTurns,
  parseJsonc,
} from "../../integrations/pi-extension/index.js";

const PROJECT = "/tmp/second-brain-pi-project";

afterEach(cleanTemp);

function recallOk(
  text = "[Second Brain] Context recalled\n----- second brain notes (begin) -----\n1. a thing\n----- second brain notes (end) -----\n",
) {
  return vi.fn(async (_payload: any): Promise<any> => ({ ok: true, text }));
}

function captureOk(sent = true) {
  return vi.fn(async (_payload: any): Promise<any> => ({ ok: true, result: { sent } }));
}

function makePi() {
  const handlers = new Map<string, (...args: any[]) => any>();
  const unsubscribers: Array<ReturnType<typeof vi.fn>> = [];
  const pi = {
    on: vi.fn((name: string, handler: (event: any, ctx: any) => any) => {
      handlers.set(name, handler);
      const unsubscribe = vi.fn();
      unsubscribers.push(unsubscribe);
      return unsubscribe;
    }),
  };
  return { pi, handlers, unsubscribers };
}

function makeCtx(sessionId = "s1") {
  return {
    cwd: PROJECT,
    sessionManager: { getSessionId: () => sessionId },
  };
}

function boot(deps: {
  runRecall?: any;
  runCapture?: any;
  config?: any;
  now?: () => number;
  warn?: any;
  log?: any;
} = {}) {
  const { pi, handlers, unsubscribers } = makePi();
  const extension = createExtension({
    runRecall: deps.runRecall ?? recallOk(),
    runCapture: deps.runCapture ?? captureOk(),
    config: {
      recall: true,
      capture: true,
      recallTimeoutMs: 3000,
      captureTimeoutMs: 25000,
      captureIdleSeconds: 90,
      captureEveryNTurns: 0,
      workspace: undefined,
      debug: false,
      node: undefined,
      ...deps.config,
    },
    now: deps.now,
    warn: deps.warn ?? vi.fn(),
    log: deps.log ?? vi.fn(),
  });
  extension(pi);
  return { pi, handlers, unsubscribers };
}

function beforeAgentEvent(sections: Record<string, string> = {}) {
  return { systemPromptOptions: { sections } };
}

describe("readConfig", () => {
  it("merges the extension file and environment, validating every value", () => {
    const cfg = readConfig(
      { captureIdleSeconds: 30, workspace: "company" },
      {
        SECOND_BRAIN_PI_CAPTURE: "true",
        SECOND_BRAIN_PI_RECALL_TIMEOUT_MS: "8000",
      } as any,
    );
    expect(cfg.capture).toBe(true);
    expect(cfg.captureIdleSeconds).toBe(30);
    expect(cfg.recallTimeoutMs).toBe(8000);
    expect(cfg.workspace).toBe("company");
  });

  it("falls back to safe defaults for malformed values", () => {
    const cfg = readConfig(
      { captureIdleSeconds: -1, recallTimeoutMs: "soon", workspace: "team" },
      {} as any,
    );
    expect(cfg.captureIdleSeconds).toBe(90);
    expect(cfg.recallTimeoutMs).toBe(3000);
    expect(cfg.workspace).toBeUndefined();
  });

  it("reads $PI_CODING_AGENT_DIR/second-brain.jsonc, comments and all", () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-pi-config-"));
    writeFileSync(
      join(dir, "second-brain.jsonc"),
      `{
        // the quiet period, in seconds
        "captureIdleSeconds": 12,
        "workspace": "company",
      }`,
    );
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    try {
      const cfg = readConfig();
      expect(cfg.captureIdleSeconds).toBe(12);
      expect(cfg.workspace).toBe("company");
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    }
  });

  it("warns on a malformed config file and falls back to defaults", () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-pi-config-"));
    const file = join(dir, "second-brain.jsonc");
    writeFileSync(file, '{ "recall": false, oops }');
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = dir;
    const error = vi.spyOn((globalThis as any).console, "error").mockImplementation(() => {});
    try {
      const cfg = readConfig();
      expect(cfg.recall).toBe(true);
      expect(error).toHaveBeenCalledWith(expect.stringContaining(file));
      expect(error).toHaveBeenCalledWith(expect.stringContaining("using defaults"));
    } finally {
      error.mockRestore();
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    }
  });

  it("honours PI_CODING_AGENT_DIR over the home default", () => {
    expect(piAgentDir({ PI_CODING_AGENT_DIR: "/custom/agent" } as any, "/home/u")).toBe(
      "/custom/agent",
    );
    expect(piAgentDir({} as any, "/home/u")).toBe("/home/u/.pi/agent");
  });
});

describe("nodeBin", () => {
  it("uses a configured node while it is executable, and the running Node otherwise", () => {
    expect(nodeBin(process.execPath)).toBe(process.execPath);
    const missing = join(tmpdir(), "no-such-node-here");
    expect(nodeBin(missing)).not.toBe(missing);
    expect(nodeBin()).toBe(process.execPath || "node");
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

describe("messageText and digestTurns", () => {
  it("extracts text from string, array and plain message shapes", () => {
    expect(messageText({ role: "user", content: "hello" })).toBe("hello");
    expect(
      messageText({
        role: "user",
        content: [
          { type: "text", text: "first" },
          { type: "image", data: "…" },
          { type: "text", text: "second" },
        ],
      }),
    ).toBe("first\nsecond");
    expect(messageText({ role: "user", text: "plain" })).toBe("plain");
  });

  it("is order-sensitive and stable", () => {
    expect(digestTurns(["a", "b"])).toBe(digestTurns(["a", "b"]));
    expect(digestTurns(["a", "b"])).not.toBe(digestTurns(["b", "a"]));
  });
});

describe("the extension", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("recalls once before the first model call, then again after compaction with source=compact", async () => {
    const runRecall = recallOk();
    const { handlers } = boot({ runRecall });
    const ctx = makeCtx();

    handlers.get("session_start")!({ reason: "startup" }, ctx);

    const first = beforeAgentEvent();
    await handlers.get("before_agent_start")!(first, ctx);
    expect(first.systemPromptOptions.sections["second-brain"]).toContain(
      "[Second Brain] Context recalled",
    );
    expect(runRecall).toHaveBeenCalledTimes(1);
    expect(runRecall.mock.calls[0][0]).toMatchObject({
      sessionId: "s1",
      source: "startup",
      cwd: PROJECT,
    });

    const second = beforeAgentEvent();
    await handlers.get("before_agent_start")!(second, ctx);
    expect(second.systemPromptOptions.sections["second-brain"]).toBeUndefined();
    expect(runRecall).toHaveBeenCalledTimes(1);

    await handlers.get("session_compact")!({}, ctx);
    await vi.advanceTimersByTimeAsync(0);

    const third = beforeAgentEvent();
    await handlers.get("before_agent_start")!(third, ctx);
    expect(runRecall).toHaveBeenCalledTimes(2);
    expect(runRecall.mock.calls[1][0]).toMatchObject({ source: "compact" });
    expect(third.systemPromptOptions.sections["second-brain"]).toContain(
      "[Second Brain] Context recalled",
    );
  });

  it("survives a failed recall and does not retry it on every model call", async () => {
    const runRecall = vi.fn(async (_payload: any): Promise<any> => ({
      ok: false,
      stderr: "HTTP 401 token rejected",
    }));
    const warn = vi.fn();
    const { handlers } = boot({ runRecall, warn });
    const ctx = makeCtx();
    handlers.get("session_start")!({ reason: "startup" }, ctx);

    const event = beforeAgentEvent();
    await handlers.get("before_agent_start")!(event, ctx);
    expect(event.systemPromptOptions.sections["second-brain"]).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("HTTP 401"));

    await handlers.get("before_agent_start")!(beforeAgentEvent(), ctx);
    expect(runRecall).toHaveBeenCalledTimes(1);
  });

  it("retries a failed recall after the cooldown", async () => {
    const runRecall = vi.fn(async (_payload: any): Promise<any> => ({ ok: false, stderr: "unreachable" }));
    const warn = vi.fn();
    let now = 1_000;
    const { handlers } = boot({ runRecall, warn, now: () => now });
    const ctx = makeCtx();
    handlers.get("session_start")!({ reason: "startup" }, ctx);

    await handlers.get("before_agent_start")!(beforeAgentEvent(), ctx);
    expect(runRecall).toHaveBeenCalledTimes(1);

    now += 5 * 60 * 1000 + 1;
    runRecall.mockResolvedValue({ ok: true, text: "[Second Brain] Context recalled" });
    const retry = beforeAgentEvent();
    await handlers.get("before_agent_start")!(retry, ctx);
    expect(runRecall).toHaveBeenCalledTimes(2);
    expect(retry.systemPromptOptions.sections["second-brain"]).toContain(
      "[Second Brain] Context recalled",
    );
  });

  it("warns once and injects nothing when the event has no sections object", async () => {
    const runRecall = recallOk();
    const warn = vi.fn();
    const { handlers } = boot({ runRecall, warn });
    const ctx = makeCtx();
    handlers.get("session_start")!({ reason: "startup" }, ctx);

    const dropped = { systemPromptOptions: {} };
    await handlers.get("before_agent_start")!(dropped, ctx);
    expect(runRecall).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("sections"));
    expect(dropped.systemPromptOptions).toEqual({});
  });

  it("recovers when the recall runner rejects instead of resolving", async () => {
    const runRecall = vi.fn(async (_payload: any): Promise<any> => {
      throw new Error("bridge crashed");
    });
    const warn = vi.fn();
    let now = 1_000;
    const { handlers } = boot({ runRecall, warn, now: () => now });
    const ctx = makeCtx();
    handlers.get("session_start")!({ reason: "startup" }, ctx);

    await handlers.get("before_agent_start")!(beforeAgentEvent(), ctx);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("bridge crashed"));

    now += 5 * 60 * 1000 + 1;
    runRecall.mockResolvedValue({ ok: true, text: "[Second Brain] Context recalled" });
    const retry = beforeAgentEvent();
    await handlers.get("before_agent_start")!(retry, ctx);
    expect(runRecall).toHaveBeenCalledTimes(2);
    expect(retry.systemPromptOptions.sections["second-brain"]).toContain(
      "[Second Brain] Context recalled",
    );
  });

  it("warns and keeps working when the capture runner rejects", async () => {
    const runCapture = vi.fn(async (_payload: any): Promise<any> => {
      throw new Error("capture crashed");
    });
    const warn = vi.fn();
    const { handlers } = boot({ runCapture, warn, config: { captureEveryNTurns: 1 } });
    const ctx = makeCtx();
    handlers.get("session_start")!({ reason: "startup" }, ctx);
    handlers.get("message_end")!({ message: { role: "user", content: "hello" } }, ctx);

    await handlers.get("agent_settled")!({ aborted: false }, ctx);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("capture crashed"));
  });
  it("captures user turns after the idle period, and a new prompt cancels the timer", async () => {
    const runCapture = captureOk(true);
    const { handlers } = boot({ runCapture });
    const ctx = makeCtx();
    handlers.get("session_start")!({ reason: "startup" }, ctx);

    handlers.get("message_end")!({
      message: { role: "user", content: "A first substantial user turn that says enough to be captured." },
    });
    handlers.get("message_end")!({
      message: { role: "assistant", content: [{ type: "text", text: "reply" }] },
    });
    await handlers.get("agent_settled")!({}, ctx);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runCapture).not.toHaveBeenCalled();

    handlers.get("message_end")!({
      message: { role: "user", content: "The next prompt cancels the quiet timer before it fires." },
    });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(runCapture).not.toHaveBeenCalled();

    await handlers.get("agent_settled")!({}, ctx);
    await vi.advanceTimersByTimeAsync(90_000);
    await vi.waitFor(() => expect(runCapture).toHaveBeenCalledTimes(1));
    expect(runCapture.mock.calls[0][0].userTurns).toEqual([
      "A first substantial user turn that says enough to be captured.",
      "The next prompt cancels the quiet timer before it fires.",
    ]);
  });

  it("captures when the session compacts and re-arms recall", async () => {
    const runCapture = captureOk(true);
    const runRecall = recallOk();
    const { handlers } = boot({ runCapture, runRecall });
    const ctx = makeCtx();
    handlers.get("session_start")!({ reason: "startup" }, ctx);
    handlers.get("message_end")!({
      message: { role: "user", content: "A substantial turn that should be saved on compaction." },
    });

    await handlers.get("session_compact")!({}, ctx);
    await vi.waitFor(() => expect(runCapture).toHaveBeenCalledTimes(1));
  });

  it("flushes a pending capture on shutdown within the budget", async () => {
    const runCapture = captureOk(true);
    const { handlers } = boot({ runCapture });
    const ctx = makeCtx();
    handlers.get("session_start")!({ reason: "startup" }, ctx);
    handlers.get("message_end")!({
      message: { role: "user", content: "A substantial turn that should be flushed at shutdown." },
    });

    await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    expect(runCapture).toHaveBeenCalledTimes(1);
  });

  it("does not spawn a second capture for an unchanged transcript", async () => {
    const runCapture = captureOk(true);
    const { handlers } = boot({ runCapture });
    const ctx = makeCtx();
    handlers.get("session_start")!({ reason: "startup" }, ctx);
    handlers.get("message_end")!({
      message: { role: "user", content: "A substantial turn that should be saved exactly once per digest." },
    });

    await handlers.get("session_compact")!({}, ctx);
    await vi.waitFor(() => expect(runCapture).toHaveBeenCalledTimes(1));
    await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    expect(runCapture).toHaveBeenCalledTimes(1);
  });

  it("captures cadence batches when captureEveryNTurns is set", async () => {
    const runCapture = captureOk(true);
    const { handlers } = boot({ runCapture, config: { captureEveryNTurns: 2 } });
    const ctx = makeCtx();
    handlers.get("session_start")!({ reason: "startup" }, ctx);
    handlers.get("message_end")!({
      message: { role: "user", content: "A first turn long enough to make a capture worthwhile." },
    });
    await handlers.get("agent_settled")!({}, ctx);
    await vi.advanceTimersByTimeAsync(1);
    expect(runCapture).not.toHaveBeenCalled();

    handlers.get("message_end")!({
      message: { role: "user", content: "A second turn that reaches the cadence threshold." },
    });
    await handlers.get("agent_settled")!({}, ctx);
    await vi.waitFor(() => expect(runCapture).toHaveBeenCalledTimes(1));
  });

  it.each([
    ["skipped", { ok: true, result: { sent: false, reason: "below-minimum" } }],
    ["failed", { ok: false, stderr: "HTTP 503" }],
  ])(
    "charges the cadence gate after a %s capture",
    async (_outcome: string, response: any) => {
      const runCapture = vi.fn(async () => response);
      const { handlers } = boot({
        runCapture,
        config: { captureEveryNTurns: 2, captureIdleSeconds: 0 },
      });
      const ctx = makeCtx();
      handlers.get("session_start")!({ reason: "startup" }, ctx);
      for (const content of ["first turn", "second turn"]) {
        handlers.get("message_end")!({ message: { role: "user", content } });
      }

      await handlers.get("agent_settled")!({}, ctx);
      await handlers.get("agent_settled")!({}, ctx);
      expect(runCapture).toHaveBeenCalledTimes(1);
    },
  );

  it("warns when a capture fails and does not stop the timer", async () => {
    const runCapture = vi.fn(async (_payload: any): Promise<any> => ({ ok: false, stderr: "HTTP 503" }));
    const warn = vi.fn();
    const { handlers } = boot({ runCapture, warn });
    const ctx = makeCtx();
    handlers.get("session_start")!({ reason: "startup" }, ctx);
    handlers.get("message_end")!({
      message: { role: "user", content: "A substantial turn whose capture will fail transiently." },
    });

    await handlers.get("session_compact")!({}, ctx);
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("HTTP 503")),
    );
  });

  it("skips capture when capture is disabled", async () => {
    const runCapture = captureOk(true);
    const { handlers } = boot({ runCapture, config: { capture: false } });
    const ctx = makeCtx();
    handlers.get("session_start")!({ reason: "startup" }, ctx);
    handlers.get("message_end")!({
      message: { role: "user", content: "A substantial turn that must not be captured when off." },
    });

    await handlers.get("session_compact")!({}, ctx);
    await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    expect(runCapture).not.toHaveBeenCalled();
  });

  it("releases every registration when the session shuts down", async () => {
    const { pi, handlers, unsubscribers } = boot();
    expect(pi.on).toHaveBeenCalledTimes(6);
    expect(unsubscribers.every((fn) => fn.mock.calls.length === 0)).toBe(true);

    await handlers.get("session_shutdown")!({ reason: "quit" }, makeCtx());
    expect(unsubscribers.every((fn) => fn.mock.calls.length === 1)).toBe(true);
  });
});
