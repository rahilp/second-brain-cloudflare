#!/usr/bin/env node
"use strict";
// Capture bridge for the OpenCode plugin.
//
// The plugin reads OpenCode's own session context (the messages after the last
// compaction) and hands this file plain user-turn strings. Everything that must
// not be re-implemented per adapter stays in agent-hooks-core: the threshold
// gate, secret redaction, the once-per-content claim, the 2,000-character body
// cap, and the retry spool.
//
// stdin:  { cwd, sessionId, userTurns: string[], timeoutMs? }
// stdout: { sent: boolean, reason?: string } as one JSON line.
const core = require(require("./resolve-core.cjs")());

const NAMESPACE = "opencode";
const PER_CLIENT_ENV_VAR = "SECOND_BRAIN_HOOK_CAPTURE_OPENCODE";
const DEFAULT_CAPTURE_TIMEOUT_MS = 20000;
const PRIVATE_TAG = /<private>[\s\S]*?<\/private>/gi;

/** The whole turn disappears when the person marked it private; otherwise table cells are collapsed. */
function sanitizeTurn(value) {
  let text = String(value ?? "");
  text = text.replace(PRIVATE_TAG, "[redacted]");
  if (!text.replace(/\[redacted\]/gi, "").trim()) return "";
  text = core.stripInjectedContext(text);
  return text.trim();
}

function sanitizeTurns(userTurns) {
  if (!Array.isArray(userTurns)) return [];
  return userTurns.map(sanitizeTurn).filter(Boolean);
}

async function run(payload = {}, overrides = {}) {
  const p = payload && typeof payload === "object" ? payload : {};
  const cwd = typeof p.cwd === "string" && p.cwd ? p.cwd : process.cwd();
  const sessionId = typeof p.sessionId === "string" ? p.sessionId : "";
  const userTurns = sanitizeTurns(p.userTurns);
  const captureTimeoutMs =
    Number.isFinite(p.timeoutMs) && p.timeoutMs > 0
      ? p.timeoutMs
      : DEFAULT_CAPTURE_TIMEOUT_MS;

  const projectName = core.parseProjectLabel(core.gitRemoteUrl(cwd), cwd);
  const meta = {
    hostLabel: "OpenCode",
    projectName,
    project: core.projectSlug(projectName),
    timestamp: new Date().toISOString(),
    workspace: core.resolveWorkspace(process.env),
    source: "opencode-session",
  };
  // A capture is off the model's critical path, so this is where an earlier
  // OpenCode capture that could not reach the Worker gets retried. `performCapture`
  // itself only spools a failure; it never drains the spool.
  await core.flushCaptureSpool({
    namespace: NAMESPACE,
    deadline: Date.now() + 3000,
  });
  return core.performCapture({
    userTurns,
    meta,
    namespace: NAMESPACE,
    sessionId,
    perClientEnvVar: PER_CLIENT_ENV_VAR,
    captureTimeoutMs,
    ...overrides,
  });
}

async function main() {
  const payload = await core.readStdinJson();
  const result = await run(payload);
  process.stdout.write(
    `${JSON.stringify({ sent: result.sent === true, reason: result.reason })}\n`,
  );
}

module.exports = {
  NAMESPACE,
  PER_CLIENT_ENV_VAR,
  DEFAULT_CAPTURE_TIMEOUT_MS,
  sanitizeTurn,
  sanitizeTurns,
  run,
  main,
};

if (require.main === module) {
  main().catch((e) => core.fail(`session capture failed: ${e?.message ?? e}`));
}
