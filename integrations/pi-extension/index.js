// Pi Agent extension for Second Brain.
//
// Pi extensions run inside the Pi process and register lifecycle handlers; they
// are not per-event stdin/stdout scripts. That is why this integration cannot
// use the adapter shape the Claude Code, Codex, Cursor, Copilot and Gemini hooks
// share. The transport is different, but the Worker contract is not: the two
// bridge scripts in this folder call the same agent-hooks-core that every other
// adapter uses, in a Node child process.
//
// What this file adds is the Pi-specific lifecycle:
//
//   before_agent_start   recall once, before the first model call of a session,
//                        and again after a compaction; injected through
//                        systemPromptOptions.sections so Pi diffs it against
//                        the prompt the model already has
//   message_end (user)   count user turns, cancel a pending idle capture
//   agent_settled        start the quiet-period capture timer and cadence check
//   session_compact      keep the conversation just summarized, re-arm recall
//   session_shutdown     capture what is still pending, within a bounded budget
//
// The Worker already serves the full MCP tool set. This extension deliberately
// registers no tools; connect the MCP endpoint for remember/recall/brief and
// use this extension for the automatic read/write that MCP cannot do on its own.
//
// No runtime dependency: Pi reads the default export's function and the
// manifest in package.json points at this file.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants as fsConstants, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const RECALL_SCRIPT = join(HERE, "session-recall.cjs");
const CAPTURE_SCRIPT = join(HERE, "session-capture.cjs");

const RECALL_TIMEOUT_DEFAULT_MS = 3000;
const CAPTURE_TIMEOUT_DEFAULT_MS = 25000;
const CAPTURE_IDLE_DEFAULT_SECONDS = 90;
const RECALL_RETRY_COOLDOWN_MS = 5 * 60 * 1000;
const SHUTDOWN_BUDGET_MS = 5000;
const CHILD_GRACE_MS = 3000;
// The core keeps the last three user turns. Six gives the digest a little more
// context without letting a long session serialize its whole transcript.
const CAPTURE_MAX_TURNS = 6;
const RECALL_SECTION_KEY = "second-brain";

const DEFAULTS = {
  recall: true,
  capture: true,
  recallTimeoutMs: RECALL_TIMEOUT_DEFAULT_MS,
  captureTimeoutMs: CAPTURE_TIMEOUT_DEFAULT_MS,
  captureIdleSeconds: CAPTURE_IDLE_DEFAULT_SECONDS,
  captureEveryNTurns: 0,
  workspace: undefined,
  debug: false,
  node: undefined,
};

/**
 * Pi runs on Node, so process.execPath already is a Node binary. `preferred`
 * is the "node" setting (or SECOND_BRAIN_NODE): an absolute path for a
 * computer where that is not the Node the person wants, such as the desktop
 * app's private runtime. It wins while it is executable.
 */
export function nodeBin(preferred) {
  if (preferred) {
    try {
      accessSync(preferred, fsConstants.X_OK);
      return preferred;
    } catch {
      /* fall back to the Node running Pi */
    }
  }
  return process.execPath || "node";
}

/**
 * Remove trailing commas outside strings. This is a scanner, not a regex: a
 * regex cannot tell `{"a":"x,}"}` from a trailing comma and would silently
 * corrupt a string value.
 */
function stripTrailingCommas(content) {
  let out = "";
  let inString = false;
  for (let i = 0; i < content.length; i++) {
    const char = content[i];
    if (inString) {
      out += char;
      if (char === "\\") {
        out += content[++i] ?? "";
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }
    if (char === ",") {
      let next = i + 1;
      while (next < content.length && /\s/.test(content[next])) next++;
      if (content[next] === "}" || content[next] === "]") continue;
    }
    out += char;
  }
  return out;
}

/** Comments and trailing commas outside strings, enough for a hand-edited JSONC config. */
export function parseJsonc(content) {
  let result = "";
  let inString = false;
  let lineComment = false;
  let blockComment = false;
  for (let i = 0; i < content.length; i++) {
    const char = content[i];
    const next = content[i + 1];
    if (!lineComment && !blockComment && char === '"') {
      let backslashes = 0;
      for (let j = i - 1; j >= 0 && content[j] === "\\"; j--) backslashes++;
      if (backslashes % 2 === 0) inString = !inString;
      result += char;
      continue;
    }
    if (inString) {
      result += char;
      continue;
    }
    if (!lineComment && !blockComment && char === "/" && next === "/") {
      lineComment = true;
      i++;
      continue;
    }
    if (!lineComment && !blockComment && char === "/" && next === "*") {
      blockComment = true;
      i++;
      continue;
    }
    if (lineComment) {
      if (char === "\n") {
        lineComment = false;
        result += char;
      }
      continue;
    }
    if (blockComment) {
      if (char === "*" && next === "/") {
        blockComment = false;
        i++;
        continue;
      }
      if (char === "\n") result += char;
      continue;
    }
    result += char;
  }
  return stripTrailingCommas(result);
}

export function piAgentDir(env = process.env, home = homedir()) {
  return env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent");
}

function readConfigFile(env = process.env, home = homedir()) {
  for (const name of ["second-brain.jsonc", "second-brain.json"]) {
    const file = join(piAgentDir(env, home), name);
    try {
      return JSON.parse(parseJsonc(readFileSync(file, "utf8")));
    } catch (e) {
      if (e && e.code === "ENOENT") continue;
      // A typo must not look like an empty config: the file is ignored, so say
      // which one and why before the defaults take over.
      console.error(
        `[second-brain] ignoring ${file}: ${e?.message ?? e}; using defaults`,
      );
      return {};
    }
  }
  return {};
}

function boolValue(value, fallback) {
  if (value === true || value === "true" || value === 1 || value === "1")
    return true;
  if (value === false || value === "false" || value === 0 || value === "0")
    return false;
  return fallback;
}

function stringValue(value) {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function intValue(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max)
    return fallback;
  return n;
}

export function readConfig(
  file = readConfigFile(),
  env = process.env,
) {
  const merged = {
    ...DEFAULTS,
    ...(file && typeof file === "object" ? file : {}),
  };
  const workspace =
    merged.workspace === "company" || merged.workspace === "personal"
      ? merged.workspace
      : undefined;
  return {
    recall: boolValue(
      env.SECOND_BRAIN_PI_RECALL,
      boolValue(merged.recall, true),
    ),
    capture: boolValue(
      env.SECOND_BRAIN_PI_CAPTURE,
      boolValue(merged.capture, true),
    ),
    recallTimeoutMs: intValue(
      env.SECOND_BRAIN_PI_RECALL_TIMEOUT_MS,
      intValue(merged.recallTimeoutMs, DEFAULTS.recallTimeoutMs, 500, 30000),
      500,
      30000,
    ),
    captureTimeoutMs: intValue(
      env.SECOND_BRAIN_PI_CAPTURE_TIMEOUT_MS,
      intValue(merged.captureTimeoutMs, DEFAULTS.captureTimeoutMs, 1000, 60000),
      1000,
      60000,
    ),
    captureIdleSeconds: intValue(
      env.SECOND_BRAIN_PI_CAPTURE_IDLE_SECONDS,
      intValue(merged.captureIdleSeconds, DEFAULTS.captureIdleSeconds, 0, 3600),
      0,
      3600,
    ),
    captureEveryNTurns: intValue(
      env.SECOND_BRAIN_PI_CAPTURE_EVERY_N_TURNS,
      intValue(merged.captureEveryNTurns, DEFAULTS.captureEveryNTurns, 0, 100),
      0,
      100,
    ),
    workspace,
    debug: boolValue(
      env.SECOND_BRAIN_PI_DEBUG,
      boolValue(merged.debug, false),
    ),
    node: stringValue(env.SECOND_BRAIN_NODE) ?? stringValue(merged.node),
  };
}

// ── Message helpers ─────────────────────────────────────────────────────────

/** One message to its text, without tool or media parts. */
export function messageText(message) {
  if (!message || typeof message !== "object") return "";
  if (typeof message.text === "string") return message.text;
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && part.type === "text" && typeof part.text === "string")
        return part.text;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

export function digestTurns(turns) {
  return createHash("sha1")
    .update(JSON.stringify(turns ?? []))
    .digest("hex");
}

function firstLine(text) {
  return String(text ?? "")
    .trim()
    .split("\n")[0]
    .slice(0, 300);
}

/**
 * Resolve with `promise` or `fallback` after `ms`, whichever is first. The
 * timer is unref'd and cleared, so a fast promise never leaves a live handle
 * that delays Pi's shutdown.
 */
function withTimeout(promise, ms, fallback) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), Math.max(0, ms));
    if (typeof timer.unref === "function") timer.unref();
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

/** One short-lived Node child per bridge call. Resolves, never rejects. */
function runNode(script, payload, { timeoutMs, cwd, env, node }) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    let child;
    const childEnv = { ...process.env, ...env };
    // Node's built-in fetch does not honor HTTPS_PROXY by default. Pi may be
    // behind one (and Windows corporate setups often are), so ask Node to use
    // the environment proxy in the bridge child. On Node versions that do not
    // know the variable it is simply ignored.
    if (childEnv.NODE_USE_ENV_PROXY === undefined)
      childEnv.NODE_USE_ENV_PROXY = "1";
    try {
      child = spawn(nodeBin(node), [script], {
        cwd: cwd || process.cwd(),
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (e) {
      resolve({
        code: null,
        stdout: "",
        stderr: e?.message ?? String(e),
        timedOut: false,
      });
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      finish({ code: null, stdout, stderr, timedOut: true });
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (e) =>
      finish({
        code: null,
        stdout,
        stderr: stderr + (e?.message ?? String(e)),
        timedOut: false,
      }),
    );
    child.on("close", (code) =>
      finish({ code, stdout, stderr, timedOut: false }),
    );
    // An early exit closes the pipe; writing the payload then raises EPIPE on
    // stdin, which would otherwise be an unhandled stream error.
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

// ── Extension ───────────────────────────────────────────────────────────────

/**
 * `deps` exists for tests: runRecall/runCapture replace the child processes,
 * config bypasses the config file, and log receives debug lines.
 */
export function createExtension(deps = {}) {
  return function secondBrainPi(pi) {
    const runtime = new Runtime(pi, deps);
    runtime.register();
  };
}

function emptySessionState() {
  return {
    sessionId: "",
    cwd: "",
    userTurns: [],
    captureTimer: null,
    captureInFlight: null,
    lastCapturedDigest: null,
    lastCapturedTurnCount: 0,
    recallText: "",
    recallStatus: "idle",
    recallFailedAt: 0,
    recalledOnce: false,
    injected: false,
    injectionWarned: false,
  };
}

class Runtime {
  constructor(pi, deps = {}) {
    this.pi = pi;
    this.config = deps.config ?? readConfig();
    this.now = deps.now ?? (() => Date.now());
    this.warn =
      deps.warn ?? ((message) => console.error(`[second-brain] ${message}`));
    this.log =
      deps.log ??
      (this.config.debug
        ? (message) => console.error(`[second-brain] ${message}`)
        : () => {});

    this.runRecall =
      deps.runRecall ?? ((payload) => this.defaultRecall(payload));
    this.runCapture =
      deps.runCapture ?? ((payload) => this.defaultCapture(payload));

    this.state = emptySessionState();
    this.unsubscribers = [];
  }

  register() {
    this.unsubscribers = [
      this.pi.on("session_start", (event, ctx) =>
        this.onSessionStart(event, ctx),
      ),
      this.pi.on("before_agent_start", (event, ctx) =>
        this.onBeforeAgentStart(event, ctx),
      ),
      this.pi.on("message_end", (event, ctx) => this.onMessageEnd(event, ctx)),
      this.pi.on("agent_settled", (event, ctx) =>
        this.onAgentSettled(event, ctx),
      ),
      this.pi.on("session_compact", (event, ctx) =>
        this.onSessionCompact(event, ctx),
      ),
      this.pi.on("session_shutdown", (event, ctx) =>
        this.onSessionShutdown(event, ctx),
      ),
    ];
    this.log(
      `registered (recall ${this.config.recall ? "on" : "off"}, capture ${this.config.capture ? "on" : "off"}, idle ${this.config.captureIdleSeconds}s)`,
    );
  }

  releaseHandlers() {
    const unsubscribers = this.unsubscribers;
    this.unsubscribers = [];
    for (const unsubscribe of unsubscribers) {
      if (typeof unsubscribe === "function") unsubscribe();
    }
  }

  sessionIdFrom(ctx) {
    try {
      const id = ctx?.sessionManager?.getSessionId?.();
      return typeof id === "string" ? id : "";
    } catch {
      return "";
    }
  }

  cwdFrom(ctx) {
    return typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : process.cwd();
  }

  workspaceEnv() {
    return this.config.workspace
      ? { SECOND_BRAIN_WORKSPACE: this.config.workspace }
      : {};
  }

  async defaultRecall(payload) {
    const result = await runNode(RECALL_SCRIPT, payload, {
      timeoutMs: this.config.recallTimeoutMs + CHILD_GRACE_MS,
      cwd: payload.cwd,
      env: this.workspaceEnv(),
      node: this.config.node,
    });
    return {
      ok: result.code === 0,
      text: result.stdout.trim(),
      stderr: result.stderr,
      timedOut: result.timedOut,
    };
  }

  async defaultCapture(payload) {
    this.log("capture child starting");
    const result = await runNode(CAPTURE_SCRIPT, payload, {
      timeoutMs: this.config.captureTimeoutMs + CHILD_GRACE_MS,
      cwd: payload.cwd,
      env: this.workspaceEnv(),
      node: this.config.node,
    });
    this.log(
      `capture child done code=${result.code} timedOut=${result.timedOut} stderr=${firstLine(result.stderr)}`,
    );
    let parsed = null;
    try {
      parsed = JSON.parse(result.stdout.trim() || "{}");
    } catch {
      /* reported below */
    }
    return {
      ok: result.code === 0,
      result: parsed,
      stderr: result.stderr,
      timedOut: result.timedOut,
    };
  }

  // ── Session lifecycle ────────────────────────────────────────────────────
  async onSessionStart(event, ctx) {
    // Pi emits session_shutdown before a session replacement, but a flush here
    // costs nothing when the previous state is already empty and guarantees
    // pending turns are never dropped by an older host.
    if (this.state.userTurns.length && this.state.sessionId) {
      await this.flush(SHUTDOWN_BUDGET_MS);
    }
    this.cancelCapture();
    this.state = emptySessionState();
    this.state.sessionId = this.sessionIdFrom(ctx);
    this.state.cwd = this.cwdFrom(ctx);
    this.log(
      `session ${this.state.sessionId || "(unknown)"} started (${event?.reason ?? "startup"})`,
    );
  }

  async onSessionShutdown() {
    try {
      await this.flush(SHUTDOWN_BUDGET_MS);
    } finally {
      this.releaseHandlers();
    }
  }

  // ── Recall ────────────────────────────────────────────────────────────────
  async onBeforeAgentStart(event, ctx) {
    if (!this.config.recall) return;
    if (!this.state.sessionId) this.state.sessionId = this.sessionIdFrom(ctx);
    this.state.cwd = this.cwdFrom(ctx);
    await this.ensureRecall();
    if (this.state.injected) return;
    if (!this.state.recallText) return;

    const sections = event?.systemPromptOptions?.sections;
    if (!sections || typeof sections !== "object") {
      if (!this.state.injectionWarned) {
        this.state.injectionWarned = true;
        this.warn(
          "recall not injected: before_agent_start event has no systemPromptOptions.sections",
        );
      }
      return;
    }
    sections[RECALL_SECTION_KEY] = this.state.recallText;
    this.state.injected = true;
  }

  async ensureRecall() {
    const state = this.state;
    if (state.recallStatus === "pending" || state.recallStatus === "done")
      return;
    if (
      state.recallStatus === "failed" &&
      this.now() - state.recallFailedAt < RECALL_RETRY_COOLDOWN_MS
    )
      return;

    // Claim before awaiting so two runs cannot both recall.
    state.recallStatus = "pending";
    const source = state.recalledOnce ? "compact" : "startup";
    let result;
    try {
      result = await this.runRecall({
        cwd: state.cwd,
        sessionId: state.sessionId,
        source,
        timeoutMs: this.config.recallTimeoutMs,
      });
    } catch (e) {
      result = { ok: false, stderr: e?.message ?? String(e) };
    }

    if (result?.ok) {
      if (result.text) state.recallText = result.text;
      state.recallStatus = "done";
      state.recalledOnce = true;
      if (result.text)
        this.log(`recalled ${result.text.length} chars for ${state.sessionId}`);
      else this.log(`no memories to inject for ${state.sessionId}`);
      return;
    }
    state.recallStatus = "failed";
    state.recallFailedAt = this.now();
    this.warn(
      `recall failed${result?.timedOut ? " (timeout)" : ""}${result?.stderr ? `: ${firstLine(result.stderr)}` : ""}`,
    );
  }

  // ── Capture ───────────────────────────────────────────────────────────────
  onMessageEnd(event) {
    const message = event?.message;
    if (message?.role !== "user") return;
    const text = messageText(message).trim();
    if (!text) return;
    this.cancelCapture();
    this.state.userTurns.push(text);
  }

  async onAgentSettled() {
    if (!this.config.capture || !this.state.userTurns.length) return;
    await this.maybeCadenceCapture();
    this.scheduleCapture();
  }

  async onSessionCompact() {
    this.state.recallStatus = "idle";
    this.state.recallText = "";
    this.state.injected = false;
    if (this.config.capture && this.state.userTurns.length)
      void this.captureNow().catch((e) =>
        this.warn(`compaction capture failed: ${firstLine(e?.message ?? e)}`),
      );
  }

  async maybeCadenceCapture() {
    if (this.config.captureEveryNTurns <= 0) return;
    const turns = this.state.userTurns.length;
    if (turns - this.state.lastCapturedTurnCount >= this.config.captureEveryNTurns)
      await this.captureNow();
  }

  scheduleCapture() {
    if (this.config.captureIdleSeconds <= 0) return;
    if (!this.state.userTurns.length) return;
    this.cancelCapture();
    const timer = setTimeout(() => {
      this.state.captureTimer = null;
      void this.captureNow().catch((e) =>
        this.warn(`idle capture failed: ${firstLine(e?.message ?? e)}`),
      );
    }, this.config.captureIdleSeconds * 1000);
    if (typeof timer.unref === "function") timer.unref();
    this.state.captureTimer = timer;
  }

  cancelCapture() {
    if (this.state.captureTimer) {
      clearTimeout(this.state.captureTimer);
      this.state.captureTimer = null;
    }
  }

  /**
   * One capture per session at a time. A repeated digest is skipped locally so
   * an idle settle after an unchanged transcript does not spawn a child that
   * would only be refused by the core's own claim.
   */
  async captureNow() {
    if (!this.config.capture || !this.state.sessionId) return;
    if (this.state.captureInFlight) return this.state.captureInFlight;

    const promise = (async () => {
      const state = this.state;
      this.log(`capture start for ${state.sessionId}`);
      const userTurns = state.userTurns.slice(-CAPTURE_MAX_TURNS);
      if (!userTurns.length) return;
      const digest = digestTurns(userTurns);
      if (digest === state.lastCapturedDigest) {
        state.lastCapturedTurnCount = state.userTurns.length;
        return;
      }

      this.log(`capture running for ${state.sessionId}`);
      let result;
      try {
        result = await this.runCapture({
          cwd: state.cwd,
          sessionId: state.sessionId,
          userTurns,
          timeoutMs: this.config.captureTimeoutMs,
        });
      } catch (e) {
        result = { ok: false, stderr: e?.message ?? String(e) };
      }
      if (result?.ok && result.result?.sent) {
        state.lastCapturedDigest = digest;
        this.log(`captured ${userTurns.length} user turns for ${state.sessionId}`);
      } else if (result?.ok && result.result?.reason === "already-captured") {
        state.lastCapturedDigest = digest;
      } else if (!result?.ok) {
        this.warn(
          `capture failed${result?.timedOut ? " (timeout)" : ""}${result?.stderr ? `: ${firstLine(result.stderr)}` : ""}`,
        );
      } else {
        this.log(
          `capture skipped for ${state.sessionId}: ${result.result?.reason ?? "unknown"}`,
        );
      }
      state.lastCapturedTurnCount = state.userTurns.length;
    })();

    this.state.captureInFlight = promise;
    try {
      return await promise;
    } finally {
      this.state.captureInFlight = null;
    }
  }

  async flush(budgetMs) {
    this.cancelCapture();
    if (!this.state.userTurns.length) return;
    const deadline = this.now() + budgetMs;
    await withTimeout(
      this.captureNow(),
      Math.max(0, deadline - this.now()),
      undefined,
    );
  }

}

export default createExtension();
