#!/usr/bin/env node
'use strict';
// UserPromptSubmit hook for Devin CLI/Desktop.
//
// This hook fires for every user turn, so it must cost no network request and
// print nothing. It only sanitizes the typed prompt into the bounded local
// store that session-end.js reads once. Devin rotates prompt_id on every user
// prompt; storing it lets a duplicated delivery of the same turn collapse.
const core = require('../agent-hooks-core/core');
const { appendPrompt, sweepOrphans } = require('./prompt-store');

const NAMESPACE = 'devin';
const PER_CLIENT_ENV_VAR = 'SECOND_BRAIN_HOOK_CAPTURE_DEVIN';

function normalizePromptEvent(payload, env = process.env) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const sessionId = typeof p.session_id === 'string' ? p.session_id
    : typeof p.sessionId === 'string' ? p.sessionId : '';
  const promptId = typeof p.prompt_id === 'string' ? p.prompt_id
    : typeof p.promptId === 'string' ? p.promptId : '';
  const prompt = typeof p.prompt === 'string' ? p.prompt : '';
  const projectDir = typeof env.DEVIN_PROJECT_DIR === 'string' && env.DEVIN_PROJECT_DIR
    ? env.DEVIN_PROJECT_DIR : '';
  const cwd = projectDir || (typeof p.cwd === 'string' && p.cwd ? p.cwd : process.cwd());
  return { sessionId, promptId, prompt, cwd };
}

/**
 * Persists one prompt when capture is enabled and static Second Brain
 * credentials exist. Returns a reason object for tests; the hook itself stays
 * silent either way because this is a per-turn path.
 */
function runUserPrompt(payload, overrides = {}) {
  const env = overrides.env ?? process.env;
  if (!core.captureEnabled(env, PER_CLIENT_ENV_VAR)) return { stored: false, reason: 'disabled' };
  const creds = core.loadCredentials(env, overrides.configPath);
  if (!creds) return { stored: false, reason: 'no-credentials' };
  const { sessionId, promptId, prompt } = normalizePromptEvent(payload, env);
  sweepOrphans(overrides.cacheDir ?? core.CACHE_DIR);
  return appendPrompt({
    sessionId,
    promptId,
    text: prompt,
    token: creds.token,
    cacheDir: overrides.cacheDir,
    now: overrides.now,
  });
}

async function main() {
  const payload = await core.readStdinJson();
  runUserPrompt(payload);
}

module.exports = {
  NAMESPACE,
  PER_CLIENT_ENV_VAR,
  normalizePromptEvent,
  runUserPrompt,
  main,
};

if (require.main === module) {
  // A local persistence problem is reported nowhere on this hot path: a hook
  // error on every typed message is worse than a missing automatic capture.
  main().catch(() => {});
}
