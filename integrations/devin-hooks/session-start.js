#!/usr/bin/env node
'use strict';
// SessionStart hook for Devin CLI and Devin Desktop: recall injection.
//
// Devin's documented stdout contract is the nested hookSpecificOutput shape.
// Locally the agent waits for SessionStart before the first turn, but that is
// still the user's session-start path, so the network budget is the tight cap
// used by the other synchronous lightweight adapters rather than Claude's
// generous two-phase budget. Resume already carries the earlier context, so it
// is the one source skipped.
const {
  readStdinJson,
  performRecall,
  flushCaptureSpool,
  fail,
  CACHE_DIR,
} = require('../agent-hooks-core/core');
const { sweepOrphans } = require('./prompt-store');

const NAMESPACE = 'devin';
const CAP_MS = 3000;
const SKIP_SOURCES = new Set(['resume']);

/**
 * Devin documents `session_id` and `source`; the project root arrives in the
 * DEVIN_PROJECT_DIR environment variable, not in the stdin payload. Accepting
 * payload cwd is only a defensive fallback for tests and future host versions.
 */
function normalizeStartEvent(payload, env = process.env) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const sessionId = typeof p.session_id === 'string' ? p.session_id
    : typeof p.sessionId === 'string' ? p.sessionId : '';
  const projectDir = typeof env.DEVIN_PROJECT_DIR === 'string' && env.DEVIN_PROJECT_DIR
    ? env.DEVIN_PROJECT_DIR : '';
  const cwd = projectDir || (typeof p.cwd === 'string' && p.cwd ? p.cwd : process.cwd());
  const source = typeof p.source === 'string' && p.source ? p.source : 'startup';
  return { sessionId, cwd, source };
}

/** No stdout at all for an empty recall: an empty JSON object would only risk a host-side parse error. */
function emitAdditionalContext(text) {
  if (!text) return false;
  process.stdout.write(`${JSON.stringify({
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text },
  })}\n`);
  return true;
}

/** The testable flow. Overrides are the shared core's env/configPath/cacheDir injection points. */
async function runSessionStart(payload, overrides = {}) {
  const started = Date.now();
  const env = overrides.env ?? process.env;
  // Orphaned prompt stores are swept here as well as in the per-turn hook:
  // that one only runs when capture is enabled, and plaintext prompts must
  // age out either way. Local filesystem work, so it costs no network budget.
  sweepOrphans(overrides.cacheDir ?? CACHE_DIR);
  const { sessionId, cwd, source } = normalizeStartEvent(payload, env);
  const capMs = Number.isFinite(overrides.capMs) && overrides.capMs > 0 ? overrides.capMs : CAP_MS;
  const text = await performRecall({
    cwd,
    sessionId,
    source,
    skipSources: SKIP_SOURCES,
    namespace: NAMESPACE,
    capMs,
    ...overrides,
  });
  if (text) emitAdditionalContext(text);
  await flushCaptureSpool({
    env,
    configPath: overrides.configPath,
    cacheDir: overrides.cacheDir,
    namespace: NAMESPACE,
    deadline: started + capMs,
  });
  return text;
}

async function main() {
  const payload = await readStdinJson();
  await runSessionStart(payload);
}

module.exports = {
  NAMESPACE,
  CAP_MS,
  SKIP_SOURCES,
  normalizeStartEvent,
  emitAdditionalContext,
  runSessionStart,
  main,
};

if (require.main === module) {
  main().catch((e) => fail(`recall failed: ${e?.message ?? e}`));
}
