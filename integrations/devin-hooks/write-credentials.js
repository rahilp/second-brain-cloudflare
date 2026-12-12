#!/usr/bin/env node
'use strict';
// Writes the shared Second Brain credential file used by the CLI, desktop app
// and every hook adapter. Keeping this tiny writer in a file lets install.sh
// and install.ps1 invoke the same code instead of drifting apart.
const fs = require('node:fs');

// `--validate <file>` exits 0 only when the file is JSON with a usable
// workerUrl and authToken, so the installers can tell real credentials apart
// from an empty or malformed leftover before deciding to reuse them.
if (process.argv[2] === '--validate') {
  const target = process.argv[3];
  let ok = false;
  try {
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
    ok = Boolean(parsed && typeof parsed.workerUrl === 'string' && parsed.workerUrl.trim()
      && typeof parsed.authToken === 'string' && parsed.authToken.trim());
  } catch { /* unreadable or malformed */ }
  process.exit(ok ? 0 : 1);
}

const { WORKER_URL, TOKEN, CONFIG_FILE } = process.env;
if (!WORKER_URL || !TOKEN || !CONFIG_FILE) {
  console.error('WORKER_URL, TOKEN and CONFIG_FILE are required');
  process.exit(2);
}
let existing = {};
try { existing = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) || {}; } catch { /* replace malformed credentials */ }
const next = { ...existing, workerUrl: WORKER_URL, authToken: TOKEN };
const tmp = `${CONFIG_FILE}.tmp-${process.pid}`;
fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
fs.renameSync(tmp, CONFIG_FILE);
try { fs.chmodSync(CONFIG_FILE, 0o600); } catch { /* best effort on Windows */ }
