#!/usr/bin/env node
"use strict";
// Recall bridge for the OpenCode plugin.
//
// OpenCode V2 plugins run inside the OpenCode server, not as a per-event child
// process. The shared hook core is CommonJS and calls process.exitCode on a
// failed request, so the plugin runs this file in a short-lived Node child
// instead of requiring the core in-process: one recall, one process, one exit
// code, and the OpenCode server is never marked as failing.
//
// stdin:  { cwd, sessionId, source: "startup" | "compact", timeoutMs? }
// stdout: the framed recall block, or nothing when there is nothing to say.
const core = require(require("./resolve-core.cjs")());

const NAMESPACE = "opencode";
const DEFAULT_CAP_MS = 3000;

/**
 * `source` is the OpenCode context hook's own reason, not a transcript event:
 * "startup" on the first model call of a session, "compact" after OpenCode
 * replaced the transcript with a summary. The core's session cache makes the
 * second one re-emit the block already paid for instead of searching again.
 */
async function run(payload = {}, overrides = {}) {
  const p = payload && typeof payload === "object" ? payload : {};
  const cwd = typeof p.cwd === "string" && p.cwd ? p.cwd : process.cwd();
  const sessionId = typeof p.sessionId === "string" ? p.sessionId : "";
  const source = p.source === "compact" ? "compact" : "startup";
  const capMs =
    Number.isFinite(p.timeoutMs) && p.timeoutMs > 0
      ? p.timeoutMs
      : DEFAULT_CAP_MS;
  return core.performRecall({
    cwd,
    sessionId,
    source,
    namespace: NAMESPACE,
    capMs,
    ...overrides,
  });
}

async function main() {
  if (!core.loadCredentials()) {
    core.fail(
      `no credentials: set SECOND_BRAIN_URL/SECOND_BRAIN_TOKEN or write ${core.CONFIG_PATH}`,
    );
    return;
  }
  const payload = await core.readStdinJson();
  const text = await run(payload);
  if (text) process.stdout.write(text);
}

module.exports = { NAMESPACE, DEFAULT_CAP_MS, run, main };

if (require.main === module) {
  main().catch((e) => core.fail(`recall failed: ${e?.message ?? e}`));
}
