// OpenCode V2 plugin for Second Brain.
//
// OpenCode plugins run in the OpenCode server and register callbacks; they are
// not per-event stdin/stdout scripts. That is why this integration cannot use
// the adapter shape the Claude Code, Codex, Cursor, Copilot and Gemini hooks
// share. The transport is different, but the Worker contract is not: the two
// bridge scripts in this folder call the same agent-hooks-core that every
// other adapter uses, in a Node child process.
//
// What this file adds is the OpenCode-specific lifecycle:
//
//   session.hook("context")     recall once, before the first model call of a
//                               session, and again after a compaction
//   session.hook("prompt")      count user turns, cancel a pending idle capture
//   session.hook("compaction")  keep the conversation about to be summarized
//   event stream                capture on idle/end, re-arm recall after compaction
//
// The Worker already serves the full MCP tool set. This plugin deliberately
// registers no tools; connect the MCP endpoint for remember/recall/brief and
// use this plugin for the automatic read/write that MCP cannot do on its own.
//
// No runtime dependency: OpenCode reads the default export's `id` and
// `setup()`. `Plugin.define` from @opencode/plugin is an identity helper, so a
// plain object keeps this integration installable from a checkout without a
// 175 MB node_modules tree.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants as fsConstants, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const RECALL_SCRIPT = join(HERE, "session-recall.cjs");
const CAPTURE_SCRIPT = join(HERE, "session-capture.cjs");

const RECALL_TIMEOUT_DEFAULT_MS = 3000;
const CAPTURE_TIMEOUT_DEFAULT_MS = 25000;
const CAPTURE_IDLE_DEFAULT_SECONDS = 90;
const RECALL_RETRY_COOLDOWN_MS = 5 * 60 * 1000;
const SESSION_LOOKUP_COOLDOWN_MS = 5 * 60 * 1000;
const UNKNOWN_SESSION_META = Object.freeze({
  parentID: null,
  directory: null,
  unknown: true,
});
const SHUTDOWN_BUDGET_MS = 5000;
const CHILD_GRACE_MS = 3000;
// The core keeps the last three user turns. Six gives the digest a little more
// context without letting a long session serialize its whole transcript.
const CAPTURE_MAX_TURNS = 6;
// A long-lived OpenCode server can see many sessions. Bound the per-session
// bookkeeping so it does not hold every transcript slice forever; a session
// that comes back is looked up again and re-tracked.
const MAX_TRACKED_SESSIONS = 256;
// Distinguishes a lookup that ran out of time from a real answer (including a
// successful "no such session"), so a timeout is never cached as metadata.
const SESSION_LOOKUP_TIMEOUT = Symbol("session lookup timed out");

const EVENT_TYPES = [
  "session.created",
  "session.moved",
  "session.idle",
  "session.deleted",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.compaction.ended",
  "location.shutdown",
];

/**
 * OpenCode plugins run inside the Bun host, where process.execPath is the
 * opencode binary itself. Spawning that with a script path re-enters the CLI
 * and fails, so resolve the person's Node from PATH. Windows uses `;` as the
 * PATH separator and names the executable `node.exe`.
 *
 * `preferred` is the "node" setting (or SECOND_BRAIN_NODE): an absolute path
 * for a computer where node is not on PATH, such as the desktop app's private
 * runtime. It wins while it is executable; a stale one falls back to PATH.
 */
let cachedNode;
export function nodeBin(preferred) {
  if (preferred) {
    try {
      accessSync(preferred, fsConstants.X_OK);
      return preferred;
    } catch {
      /* fall back to PATH */
    }
  }
  if (cachedNode) return cachedNode;
  const names = process.platform === "win32" ? ["node.exe", "node"] : ["node"];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      try {
        accessSync(candidate, fsConstants.X_OK);
        cachedNode = candidate;
        return candidate;
      } catch {
        /* next candidate */
      }
    }
  }
  cachedNode = "node";
  return cachedNode;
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
    // Node's built-in fetch does not honor HTTPS_PROXY by default. The
    // OpenCode server may be behind one (and Windows corporate setups often
    // are), so ask Node to use the environment proxy in the bridge child. On
    // Node versions that do not know the variable it is simply ignored.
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

// ── Config ──────────────────────────────────────────────────────────────────
//
// Options can come from three places, later wins: the plugin's own config file,
// the object form in opencode.json, then the environment. The config file is
// read at setup, so a change takes effect on /reload or the next session.
//
//   ~/.config/opencode/second-brain.json(c)
//   {
//     "captureIdleSeconds": 90,
//     "captureEveryNTurns": 0,
//     "captureSubagents": false,
//     "workspace": "company"
//   }
const DEFAULTS = {
  recall: true,
  capture: true,
  recallTimeoutMs: RECALL_TIMEOUT_DEFAULT_MS,
  captureTimeoutMs: CAPTURE_TIMEOUT_DEFAULT_MS,
  captureIdleSeconds: CAPTURE_IDLE_DEFAULT_SECONDS,
  captureEveryNTurns: 0,
  captureSubagents: false,
  recallSubagents: false,
  workspace: undefined,
  debug: false,
  node: undefined,
};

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

function configDir() {
  if (process.env.OPENCODE_CONFIG_DIR) return process.env.OPENCODE_CONFIG_DIR;
  if (process.env.XDG_CONFIG_HOME) {
    return join(process.env.XDG_CONFIG_HOME, "opencode");
  }
  return join(homedir(), ".config", "opencode");
}

function readConfigFile() {
  for (const name of ["second-brain.jsonc", "second-brain.json"]) {
    const file = join(configDir(), name);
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
  options = {},
  file = readConfigFile(),
  env = process.env,
) {
  const merged = {
    ...DEFAULTS,
    ...(file && typeof file === "object" ? file : {}),
    ...(options && typeof options === "object" ? options : {}),
  };
  const workspace =
    merged.workspace === "company" || merged.workspace === "personal"
      ? merged.workspace
      : undefined;
  return {
    recall: boolValue(
      env.SECOND_BRAIN_OPENCODE_RECALL,
      boolValue(merged.recall, true),
    ),
    capture: boolValue(
      env.SECOND_BRAIN_OPENCODE_CAPTURE,
      boolValue(merged.capture, true),
    ),
    recallTimeoutMs: intValue(
      env.SECOND_BRAIN_OPENCODE_RECALL_TIMEOUT_MS,
      intValue(merged.recallTimeoutMs, DEFAULTS.recallTimeoutMs, 500, 30000),
      500,
      30000,
    ),
    captureTimeoutMs: intValue(
      env.SECOND_BRAIN_OPENCODE_CAPTURE_TIMEOUT_MS,
      intValue(merged.captureTimeoutMs, DEFAULTS.captureTimeoutMs, 1000, 60000),
      1000,
      60000,
    ),
    captureIdleSeconds: intValue(
      env.SECOND_BRAIN_OPENCODE_CAPTURE_IDLE_SECONDS,
      intValue(merged.captureIdleSeconds, DEFAULTS.captureIdleSeconds, 0, 3600),
      0,
      3600,
    ),
    captureEveryNTurns: intValue(
      env.SECOND_BRAIN_OPENCODE_CAPTURE_EVERY_N_TURNS,
      intValue(merged.captureEveryNTurns, DEFAULTS.captureEveryNTurns, 0, 100),
      0,
      100,
    ),
    captureSubagents: boolValue(
      env.SECOND_BRAIN_OPENCODE_CAPTURE_SUBAGENTS,
      boolValue(merged.captureSubagents, false),
    ),
    recallSubagents: boolValue(
      env.SECOND_BRAIN_OPENCODE_RECALL_SUBAGENTS,
      boolValue(merged.recallSubagents, false),
    ),
    workspace,
    debug: boolValue(
      env.SECOND_BRAIN_OPENCODE_DEBUG,
      boolValue(merged.debug, false),
    ),
    node: stringValue(env.SECOND_BRAIN_NODE) ?? stringValue(merged.node),
  };
}

// ── Message helpers ─────────────────────────────────────────────────────────

/** One stored or request-shaped message to its text, without tool or media parts. */
function messageText(message) {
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

/**
 * User turns only, oldest first. OpenCode has two shapes at the points this
 * plugin reads:
 *   - ctx.session.context(): { type: "user", text }
 *   - the compaction hook:   { role: "user", content: [{ type: "text", text }] }
 * Assistant text is deliberately not captured; the project's session capture
 * contract is "the last few things the person said", not a transcript dump.
 */
export function extractUserTurns(messages) {
  if (!Array.isArray(messages)) return [];
  return messages
    .filter(
      (message) =>
        message && (message.type === "user" || message.role === "user"),
    )
    .map(messageText)
    .map((text) => text.trim())
    .filter(Boolean);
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
 * that delays OpenCode's shutdown.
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

// ── Plugin ──────────────────────────────────────────────────────────────────

/**
 * `deps` exists for tests: runRecall/runCapture replace the child processes,
 * and log receives debug lines. The public plugin is the default export below.
 */
export function createPlugin(deps = {}) {
  return {
    id: "second-brain",
    async setup(ctx) {
      const runtime = new Runtime(ctx, readConfig(ctx.options), deps);
      await runtime.register();
      return () => runtime.dispose();
    },
  };
}

class Runtime {
  constructor(ctx, config, deps) {
    this.ctx = ctx;
    this.config = config;
    this.now = deps.now ?? (() => Date.now());
    this.maxTrackedSessions = deps.maxSessions ?? MAX_TRACKED_SESSIONS;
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

    this.controller = new AbortController();
    this.registrations = [];
    this.meta = new Map();
    this.lookupRetryAt = new Map();
    this.recall = new Map();
    this.recalledOnce = new Set();
    this.userTurns = new Map();
    this.captureTimers = new Map();
    this.captureInFlight = new Map();
    this.lastCapturedDigest = new Map();
    this.lastCapturedTurnCount = new Map();
    this.lastTurns = new Map();
    this.sessionOrder = new Map();
    this.disposed = false;
  }

  async register() {
    if (typeof this.ctx.session?.hook === "function") {
      const registrations = [];
      try {
        registrations.push(
          await this.ctx.session.hook("context", (event) =>
            this.onContext(event),
          ),
        );
        registrations.push(
          await this.ctx.session.hook("prompt", (event) =>
            this.onPrompt(event),
          ),
        );
        registrations.push(
          await this.ctx.session.hook("compaction", (event) =>
            this.onCompaction(event),
          ),
        );
      } catch (e) {
        for (const registration of registrations) {
          await registration?.dispose?.();
        }
        throw e;
      }
      this.registrations = registrations;
    }
    if (typeof this.ctx.event?.subscribe === "function") {
      void this.consumeEvents();
    }
    this.log(
      `registered (recall ${this.config.recall ? "on" : "off"}, capture ${this.config.capture ? "on" : "off"}, idle ${this.config.captureIdleSeconds}s)`,
    );
  }

  async consumeEvents() {
    try {
      for await (const event of this.ctx.event.subscribe({
        types: EVENT_TYPES,
        signal: this.controller.signal,
      })) {
        await this.onEvent(event).catch((e) =>
          this.warn(
            `event ${event?.type} failed: ${firstLine(e?.message ?? e)}`,
          ),
        );
      }
    } catch (e) {
      if (!this.disposed && e?.name !== "AbortError")
        this.warn(`event stream ended: ${firstLine(e?.message ?? e)}`);
    }
  }

  touchSession(sessionID) {
    if (!sessionID) return;
    this.sessionOrder.delete(sessionID);
    this.sessionOrder.set(sessionID, true);
    while (this.sessionOrder.size > this.maxTrackedSessions) {
      const oldest = this.sessionOrder.keys().next().value;
      if (oldest === undefined) break;
      this.forget(oldest);
    }
  }

  /**
   * Session metadata, cached once OpenCode answers. A lookup that times out,
   * throws, or is inside its cooldown returns `unknown: true`: no directory and
   * no parent are KNOWN, which is different from a top-level session at the
   * server's location. Recall may proceed on that guess (read-only); capture
   * must not, or it files memories under the wrong project and captures
   * subagents. `force` skips the cooldown for the rare caller that would
   * otherwise drop work.
   */
  async sessionMeta(sessionID, { force = false } = {}) {
    this.touchSession(sessionID);
    if (this.meta.has(sessionID)) return this.meta.get(sessionID);
    const retryAt = this.lookupRetryAt.get(sessionID);
    if (retryAt !== undefined) {
      if (!force && this.now() < retryAt) return UNKNOWN_SESSION_META;
      this.lookupRetryAt.delete(sessionID);
    }
    let raw;
    try {
      raw = await withTimeout(
        this.ctx.session.get({ sessionID }),
        2000,
        SESSION_LOOKUP_TIMEOUT,
      );
    } catch {
      // A synchronous failure has no metadata to cache either.
      return UNKNOWN_SESSION_META;
    }
    if (raw === SESSION_LOOKUP_TIMEOUT) {
      // A timeout is not an answer. Leave the session uncached so a later
      // lookup can succeed, but back off before paying the full timeout again:
      // a host whose session.get keeps hanging would otherwise add two seconds
      // to every context event and every capture.
      this.lookupRetryAt.set(
        sessionID,
        this.now() + SESSION_LOOKUP_COOLDOWN_MS,
      );
      return UNKNOWN_SESSION_META;
    }
    const session = raw?.data ?? raw;
    const value = {
      parentID:
        typeof session?.parentID === "string" ? session.parentID : null,
      directory:
        typeof session?.location?.directory === "string"
          ? session.location.directory
          : typeof session?.directory === "string"
            ? session.directory
            : null,
    };
    this.lookupRetryAt.delete(sessionID);
    this.meta.set(sessionID, value);
    return value;
  }

  directory(meta) {
    return meta?.directory || this.ctx.location?.directory || process.cwd();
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

  // ── Recall ────────────────────────────────────────────────────────────────
  async onContext(event) {
    if (!this.config.recall || !event?.sessionID) return;
    const sessionID = event.sessionID;
    const meta = await this.sessionMeta(sessionID);
    if (meta.parentID && !this.config.recallSubagents) return;

    const state = this.recall.get(sessionID);
    if (state === "pending" || state === "done") return;
    if (
      state &&
      typeof state === "object" &&
      state.status === "failed" &&
      this.now() - state.at < RECALL_RETRY_COOLDOWN_MS
    )
      return;

    // Claim before awaiting so two tool-driven continuations cannot both recall.
    this.recall.set(sessionID, "pending");
    const source = this.recalledOnce.has(sessionID) ? "compact" : "startup";
    const result = await this.runRecall({
      cwd: this.directory(meta),
      sessionId: sessionID,
      source,
      timeoutMs: this.config.recallTimeoutMs,
    });
    this.touchSession(sessionID);

    if (result?.ok && result.text) {
      if (!Array.isArray(event.system)) {
        // A host that changed the context event shape must not look like a
        // successful injection: warn, leave the session reclaimable, and let
        // the cooldown above pace the retry.
        this.warn(
          `recall not injected: context event has no system array for ${sessionID}`,
        );
        this.recall.set(sessionID, { status: "failed", at: this.now() });
        return;
      }
      event.system.push({ type: "text", text: result.text });
      this.recall.set(sessionID, "done");
      this.recalledOnce.add(sessionID);
      this.log(`recalled ${result.text.length} chars for ${sessionID}`);
      return;
    }
    if (result?.ok) {
      this.recall.set(sessionID, "done");
      this.recalledOnce.add(sessionID);
      this.log(`no memories to inject for ${sessionID}`);
      return;
    }
    this.recall.set(sessionID, { status: "failed", at: this.now() });
    this.warn(
      `recall failed${result?.timedOut ? " (timeout)" : ""}${result?.stderr ? `: ${firstLine(result.stderr)}` : ""}`,
    );
  }

  // ── Capture ───────────────────────────────────────────────────────────────
  onPrompt(event) {
    if (!event?.sessionID) return;
    this.cancelCapture(event.sessionID);
    this.userTurns.set(
      event.sessionID,
      (this.userTurns.get(event.sessionID) ?? 0) + 1,
    );
    this.touchSession(event.sessionID);
  }

  onCompaction(event) {
    if (!event?.sessionID) return;
    // The summary request carries the transcript that is about to disappear.
    // Capturing it is best-effort and never delays the compaction request.
    const turns = extractUserTurns(event.messages);
    if (turns.length)
      void this.captureNow(event.sessionID, turns).catch((e) =>
        this.warn(`compaction capture failed: ${firstLine(e?.message ?? e)}`),
      );
  }

  async onEvent(event) {
    const sessionID = event?.data?.sessionID;
    switch (event?.type) {
      case "session.created": {
        if (sessionID) {
          this.meta.set(sessionID, {
            parentID:
              typeof event.data.parentID === "string"
                ? event.data.parentID
                : null,
            directory:
              typeof event.data.location?.directory === "string"
                ? event.data.location.directory
                : null,
          });
          this.touchSession(sessionID);
        }
        break;
      }
      case "session.moved":
        if (sessionID) this.meta.delete(sessionID);
        break;
      case "session.idle":
        if (sessionID) await this.scheduleCapture(sessionID);
        break;
      case "session.execution.started":
        if (sessionID) this.cancelCapture(sessionID);
        break;
      case "session.execution.succeeded":
        if (sessionID) {
          // OpenCode V2's schema declares session.idle, but current releases
          // do not publish it. A completed execution is the reliable
          // equivalent: start the quiet-period timer here, not only on idle.
          await this.scheduleCapture(sessionID);
          void this.maybeCadenceCapture(sessionID).catch((e) =>
            this.warn(`cadence capture failed: ${firstLine(e?.message ?? e)}`),
          );
        }
        break;
      case "session.execution.failed":
        if (sessionID) await this.scheduleCapture(sessionID);
        break;
      case "session.execution.interrupted":
        // A person interrupting one turn is not the end of the conversation:
        // let the quiet timer decide. Shutdown, inactivity and supersession are
        // end signals and capture now.
        if (sessionID) {
          if (event.data?.reason === "user")
            await this.scheduleCapture(sessionID);
          else await this.captureNow(sessionID);
        }
        break;
      case "session.deleted": {
        if (sessionID) {
          this.cancelCapture(sessionID);
          await this.captureNow(sessionID, this.lastTurns.get(sessionID));
          this.forget(sessionID);
        }
        break;
      }
      case "session.compaction.ended":
        if (sessionID) this.recall.delete(sessionID);
        break;
      case "location.shutdown":
        await this.flushAll(SHUTDOWN_BUDGET_MS);
        break;
      default:
        break;
    }
  }

  async maybeCadenceCapture(sessionID) {
    if (this.config.captureEveryNTurns <= 0) return;
    const turns = this.userTurns.get(sessionID) ?? 0;
    const captured = this.lastCapturedTurnCount.get(sessionID) ?? 0;
    if (turns - captured >= this.config.captureEveryNTurns)
      await this.captureNow(sessionID);
  }

  async scheduleCapture(sessionID) {
    if (!this.config.capture || this.config.captureIdleSeconds <= 0) return;
    // Only sessions this plugin has seen a prompt for. A resumed session's
    // transcript is not a conversation the person just had in this window.
    if ((this.userTurns.get(sessionID) ?? 0) === 0) return;
    const meta = await this.sessionMeta(sessionID);
    if (meta.parentID && !this.config.captureSubagents) return;
    this.cancelCapture(sessionID);
    const timer = setTimeout(() => {
      this.captureTimers.delete(sessionID);
      void this.captureNow(sessionID).catch((e) =>
        this.warn(`idle capture failed: ${firstLine(e?.message ?? e)}`),
      );
    }, this.config.captureIdleSeconds * 1000);
    if (typeof timer.unref === "function") timer.unref();
    this.captureTimers.set(sessionID, timer);
  }

  cancelCapture(sessionID) {
    const timer = this.captureTimers.get(sessionID);
    if (timer) {
      clearTimeout(timer);
      this.captureTimers.delete(sessionID);
    }
  }

  async readUserTurns(sessionID) {
    try {
      const raw = await this.ctx.session.context({ sessionID });
      const messages = Array.isArray(raw) ? raw : (raw?.data ?? []);
      return extractUserTurns(messages);
    } catch {
      return this.lastTurns.get(sessionID) ?? [];
    }
  }

  /**
   * One capture per session at a time. A repeated digest is skipped locally so
   * an idle event after an unchanged transcript does not spawn a child that
   * would only be refused by the core's own claim. `turns` is supplied by the
   * compaction hook, whose transcript is no longer readable from the session.
   */
  async captureNow(sessionID, turns) {
    if (!this.config.capture || !sessionID) return;
    const existing = this.captureInFlight.get(sessionID);
    if (existing) return existing;

    const promise = (async () => {
      this.log(`capture start for ${sessionID}`);
      let meta = await this.sessionMeta(sessionID);
      // Inside the lookup cooldown the directory and parent are unknown. A
      // capture is rare and runs off the prompt path, so pay for one fresh
      // lookup rather than guess; if OpenCode still does not answer, skip.
      // The turns stay in the session and the next capture picks them up.
      if (meta.unknown) meta = await this.sessionMeta(sessionID, { force: true });
      if (meta.unknown) {
        this.log(`capture skipped for ${sessionID}: session lookup unavailable`);
        this.lastCapturedTurnCount.set(
          sessionID,
          this.userTurns.get(sessionID) ?? 0,
        );
        return;
      }
      if (meta.parentID && !this.config.captureSubagents) {
        this.lastCapturedTurnCount.set(
          sessionID,
          this.userTurns.get(sessionID) ?? 0,
        );
        return;
      }
      const userTurns = (turns ?? (await this.readUserTurns(sessionID))).slice(
        -CAPTURE_MAX_TURNS,
      );
      if (!userTurns.length) return;
      this.log(`capture read ${userTurns.length} user turns for ${sessionID}`);
      this.touchSession(sessionID);
      this.lastTurns.set(sessionID, userTurns);
      const digest = digestTurns(userTurns);
      if (digest === this.lastCapturedDigest.get(sessionID)) {
        this.lastCapturedTurnCount.set(
          sessionID,
          this.userTurns.get(sessionID) ?? userTurns.length,
        );
        return;
      }

      this.log(`capture running for ${sessionID}`);
      const result = await this.runCapture({
        cwd: this.directory(meta),
        sessionId: sessionID,
        userTurns,
        timeoutMs: this.config.captureTimeoutMs,
      });
      this.touchSession(sessionID);
      if (result?.ok && result.result?.sent) {
        this.lastCapturedDigest.set(sessionID, digest);
        this.log(`captured ${userTurns.length} user turns for ${sessionID}`);
      } else if (result?.ok && result.result?.reason === "already-captured") {
        this.lastCapturedDigest.set(sessionID, digest);
      } else if (!result?.ok) {
        this.warn(
          `capture failed${result?.timedOut ? " (timeout)" : ""}${result?.stderr ? `: ${firstLine(result.stderr)}` : ""}`,
        );
      } else {
        this.log(
          `capture skipped for ${sessionID}: ${result.result?.reason ?? "unknown"}`,
        );
      }
      this.lastCapturedTurnCount.set(
        sessionID,
        this.userTurns.get(sessionID) ?? userTurns.length,
      );
    })();

    this.captureInFlight.set(sessionID, promise);
    try {
      return await promise;
    } finally {
      this.captureInFlight.delete(sessionID);
    }
  }

  async flushAll(budgetMs) {
    const ids = new Set([
      ...this.captureTimers.keys(),
      ...this.userTurns.keys(),
      ...this.lastTurns.keys(),
    ]);
    if (!ids.size) return;
    const deadline = this.now() + budgetMs;
    for (const sessionID of ids) {
      const remaining = deadline - this.now();
      if (remaining <= 0) break;
      this.cancelCapture(sessionID);
      await withTimeout(this.captureNow(sessionID), remaining, undefined);
    }
  }

  forget(sessionID) {
    this.cancelCapture(sessionID);
    this.sessionOrder.delete(sessionID);
    this.meta.delete(sessionID);
    this.lookupRetryAt.delete(sessionID);
    this.recall.delete(sessionID);
    this.recalledOnce.delete(sessionID);
    this.userTurns.delete(sessionID);
    this.lastCapturedDigest.delete(sessionID);
    this.lastCapturedTurnCount.delete(sessionID);
    this.lastTurns.delete(sessionID);
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.controller.abort();
    for (const timer of this.captureTimers.values()) clearTimeout(timer);
    this.captureTimers.clear();
    await this.flushAll(SHUTDOWN_BUDGET_MS).catch(() => {});
    for (const registration of this.registrations) {
      try {
        await registration?.dispose?.();
      } catch {
        /* a hook that already went away is not a cleanup failure */
      }
    }
    this.registrations = [];
  }
}

export default createPlugin();
