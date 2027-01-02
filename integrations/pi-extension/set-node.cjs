#!/usr/bin/env node
'use strict';
// Records an absolute node binary as "node" in Pi's second-brain.json, so the
// extension's bridge scripts can run on a computer where node is not on PATH
// (the desktop app's private runtime). The installers call this only when
// SECOND_BRAIN_NODE is set.
//
// The extension reads second-brain.jsonc before second-brain.json. A .jsonc
// file is left alone: rewriting it would drop the person's comments. Every
// other key in second-brain.json is preserved. A problem here never fails the
// install: the extension then uses the Node Pi itself runs on.
const fs = require('node:fs');
const path = require('node:path');

function setNode({ dir, node }) {
  const jsonc = path.join(dir, 'second-brain.jsonc');
  const file = path.join(dir, 'second-brain.json');
  if (fs.existsSync(jsonc)) {
    return { ok: false, message: `left ${jsonc} unchanged; add "node": ${JSON.stringify(node)} to it to use this Node.js` };
  }
  let config = {};
  let mode;
  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, 'utf8');
    if (raw.trim()) {
      try {
        config = JSON.parse(raw);
      } catch (e) {
        return { ok: false, message: `left ${file} unchanged: it is not valid JSON (${e.message})` };
      }
      if (!config || typeof config !== 'object' || Array.isArray(config)) {
        return { ok: false, message: `left ${file} unchanged: expected a JSON object at the top level` };
      }
    }
    try { mode = fs.statSync(file).mode & 0o777; } catch { /* keep the umask default */ }
  }
  if (config.node === node) return { ok: true, message: `${file} already uses ${node}` };
  config.node = node;
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', mode !== undefined ? { mode } : undefined);
  fs.renameSync(tmp, file);
  return { ok: true, message: `Set node in ${file}` };
}

module.exports = { setNode };

if (require.main === module) {
  const node = process.env.SECOND_BRAIN_NODE;
  const dir = process.env.PI_AGENT_DIR;
  if (!node || !dir) {
    console.error('usage: SECOND_BRAIN_NODE=<node> PI_AGENT_DIR=<dir> node set-node.cjs');
    process.exit(2);
  }
  try {
    const result = setNode({ dir, node });
    (result.ok ? console.log : console.error)(result.ok ? result.message : `Warning: ${result.message}`);
  } catch (e) {
    console.error(`Warning: could not record node in ${dir}: ${e?.message ?? e}`);
  }
}
