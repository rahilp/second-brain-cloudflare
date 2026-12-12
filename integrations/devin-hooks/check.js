#!/usr/bin/env node
'use strict';
// `install.sh --check` / `install.ps1 -Check`: prove the hooks can reach the
// Worker, show what SessionStart would print, and report capture status.
const core = require('../agent-hooks-core/core');
const start = require('./session-start');
const { NAMESPACE, PER_CLIENT_ENV_VAR } = require('./user-prompt');

async function main() {
  const creds = core.loadCredentials();
  if (!creds) {
    console.error(`No credentials: set SECOND_BRAIN_URL/SECOND_BRAIN_TOKEN or write ${core.CONFIG_PATH}`);
    process.exit(1);
  }
  const res = await core.fetchWithTimeout(`${creds.baseUrl}/health`, {
    headers: { Authorization: `Bearer ${creds.token}` },
  }, 10000);
  if (!res.ok) {
    console.error(`GET /health -> HTTP ${res.status}. Token or URL is wrong.`);
    process.exit(1);
  }
  const health = await res.json();
  const major = parseInt(String(health.version ?? '').split('.')[0], 10);
  const captureOn = core.captureEnabled(process.env, PER_CLIENT_ENV_VAR);
  const last = core.lastCaptureTime(NAMESPACE, core.CACHE_DIR);
  const pending = core.readCaptureSpool(NAMESPACE, core.CACHE_DIR).length;
  console.log(`Worker ${health.version} at ${creds.baseUrl} - recall: on; session capture: ${major >= 3 && captureOn ? 'on' : major >= 3 ? 'off (disabled)' : 'off (needs 3.0+)'}`);
  console.log(`capture toggles: SECOND_BRAIN_HOOK_CAPTURE=${process.env.SECOND_BRAIN_HOOK_CAPTURE ?? '(unset)'} ${PER_CLIENT_ENV_VAR}=${process.env[PER_CLIENT_ENV_VAR] ?? '(unset)'}`);
  console.log(`last capture: ${last ? new Date(last).toISOString() : 'never'}`);
  console.log(`captures waiting to retry (spooled after a failed upload): ${pending}`);

  console.log('\n-- session-start against this brain --');
  await start.main();
  if (process.exitCode) process.exit(process.exitCode);
}

main().catch((e) => {
  console.error(e?.message ?? e);
  process.exit(1);
});
