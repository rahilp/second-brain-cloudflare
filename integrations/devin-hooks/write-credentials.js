#!/usr/bin/env node
'use strict';
// Writes the shared Second Brain credential file used by the CLI, desktop app
// and every hook adapter. Keeping this tiny writer in a file lets install.sh
// and install.ps1 invoke the same code instead of drifting apart.
const fs = require('node:fs');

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
