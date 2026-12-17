#!/usr/bin/env node
'use strict';
// SessionEnd capture for Devin CLI/Desktop.
//
// Devin's SessionEnd event carries only `reason` plus the common ids; it does
// not expose a transcript path. The user-prompt hook therefore keeps a few
// sanitized prompts locally, and this event hands exactly those turns to the
// shared capture pipeline. There is deliberately no dependency on Devin's
// private sessions database or on undocumented transcript storage.
const {
  readStdinJson,
  performCapture,
  flushCaptureSpool,
  gitRemoteUrl,
  parseProjectLabel,
  projectSlug,
  resolveWorkspace,
  fail,
  CACHE_DIR,
  CAPTURE_WANT_USER_TURNS,
} = require('../agent-hooks-core/core');
const { readPrompts, clearPrompts } = require('./prompt-store');
const { NAMESPACE, PER_CLIENT_ENV_VAR } = require('./user-prompt');

const CAPTURE_TIMEOUT_MS = 20000;
const SPOOL_FLUSH_BUDGET_MS = 3000;

function normalizeEndEvent(payload, env = process.env) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const sessionId = typeof p.session_id === 'string' ? p.session_id
    : typeof p.sessionId === 'string' ? p.sessionId : '';
  const reason = typeof p.reason === 'string' ? p.reason : '';
  const projectDir = typeof env.DEVIN_PROJECT_DIR === 'string' && env.DEVIN_PROJECT_DIR
    ? env.DEVIN_PROJECT_DIR : '';
  const cwd = projectDir || (typeof p.cwd === 'string' && p.cwd ? p.cwd : process.cwd());
  return { sessionId, reason, cwd };
}

/**
 * Reads the local prompt store, attempts one capture, then removes the store.
 * Removal after any completed attempt is intentional: a transient failure is
 * already self-contained in the capture spool, and keeping plaintext prompts
 * around after a permanent refusal or below-threshold decision has no value.
 */
async function runSessionEnd(payload, overrides = {}) {
  const env = overrides.env ?? process.env;
  const cacheDir = overrides.cacheDir ?? CACHE_DIR;
  const { sessionId, cwd } = normalizeEndEvent(payload, env);
  const userTurns = readPrompts(sessionId, cacheDir);
  if (!userTurns.length) {
    clearPrompts(sessionId, cacheDir);
    return { sent: false, reason: 'no-prompts' };
  }

  const projectName = parseProjectLabel(gitRemoteUrl(cwd), cwd);
  const meta = {
    hostLabel: 'Devin',
    projectName,
    project: projectSlug(projectName),
    timestamp: new Date().toISOString(),
    workspace: resolveWorkspace(env),
    source: 'devin-session',
  };

  await flushCaptureSpool({
    env,
    configPath: overrides.configPath,
    cacheDir,
    namespace: NAMESPACE,
    deadline: Date.now() + SPOOL_FLUSH_BUDGET_MS,
  });
  const result = await performCapture({
    // Devin's documented capture contract is the last few user turns, so the
    // gate and the body measure the same window: the store can hold one or two
    // older turns beyond it, and those must not push a thin-tailed session
    // past the capture threshold they would never be uploaded with.
    userTurns: userTurns.slice(-CAPTURE_WANT_USER_TURNS),
    meta,
    namespace: NAMESPACE,
    sessionId,
    perClientEnvVar: PER_CLIENT_ENV_VAR,
    captureTimeoutMs: CAPTURE_TIMEOUT_MS,
    ...overrides,
  });
  clearPrompts(sessionId, cacheDir);
  return result;
}

async function main() {
  const payload = await readStdinJson();
  await runSessionEnd(payload);
}

module.exports = {
  NAMESPACE,
  PER_CLIENT_ENV_VAR,
  CAPTURE_TIMEOUT_MS,
  normalizeEndEvent,
  runSessionEnd,
  main,
};

if (require.main === module) {
  main().catch((e) => fail(`session capture failed: ${e?.message ?? e}`));
}
