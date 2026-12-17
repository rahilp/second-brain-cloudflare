'use strict';
// Bounded, owner-only prompt store for the Devin hooks.
//
// Devin's UserPromptSubmit event carries the user's message, but SessionEnd
// does not carry a transcript path. This module keeps the few sanitized user
// prompts needed for session-end capture on the local machine until SessionEnd
// arrives. It is deliberately not a transcript store: prompts are redacted
// before they touch disk, capped per session, and orphaned state is swept.
//
// Layout: one directory per session, one JSON file per prompt. That avoids a
// read-modify-write race between hook processes; every prompt file is created
// with O_EXCL and renamed into place, so concurrent UserPromptSubmit events can
// at worst create two independent records rather than losing one.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const core = require('../agent-hooks-core/core');

const STORE_DIR_NAME = 'devin-prompts';
const MAX_TURNS_PER_SESSION = 6;
const MAX_TURN_CHARS = 8000;
// Read-side size ceiling for one serialized prompt record, in bytes. It must
// accept everything appendPrompt can legitimately write: a turn is capped in
// UTF-16 units, but the file is UTF-8 JSON, so the same turn costs up to 6
// bytes per unit (a control character serialized as XXXX). Anything less
// would make a valid long non-ASCII prompt write successfully and then be
// unreadable — and invisible to pruning too.
const MAX_RECORD_BYTES = MAX_TURN_CHARS * 6 + 512;
const MAX_SESSION_BYTES = 64 * 1024;
const MAX_SESSIONS = 64;
const MAX_TOTAL_BYTES = 1024 * 1024;
const ORPHAN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PRIVATE_TAG = /<private>[\s\S]*?<\/private>/gi;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

function sha1(value) {
  return crypto.createHash('sha1').update(String(value)).digest('hex');
}

/** Display-safe path component, with a hash so two hostile lookalikes cannot collide. */
function safeComponent(value, fallback) {
  const raw = String(value ?? '');
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '').slice(0, 40);
  const hash = sha1(raw).slice(0, 16);
  const base = cleaned || fallback;
  return `${base}-${hash}`;
}

function sessionDirName(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) return null;
  return safeComponent(sessionId.trim(), 'session');
}

function storeRoot(cacheDir = core.CACHE_DIR) {
  return path.join(cacheDir, STORE_DIR_NAME);
}

function sessionDir(sessionId, cacheDir = core.CACHE_DIR) {
  const name = sessionDirName(sessionId);
  return name ? path.join(storeRoot(cacheDir), name) : null;
}

/** Same private-directory contract as the capture spool: real dir, not a symlink, owner-only where modes exist. */
function ensurePrivateDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch (e) { if (e?.code !== 'EEXIST') return false; }
  let st;
  try { st = fs.lstatSync(dir); } catch { return false; }
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
    try { fs.chmodSync(dir, 0o700); st = fs.lstatSync(dir); } catch { return false; }
    if ((st.mode & 0o077) !== 0) return false;
  }
  return true;
}

/** What may be persisted. `<private>` blocks vanish before the injected-context filter can drop the whole prompt. */
function sanitizePrompt(text, token) {
  let out = String(text ?? '');
  out = out.replace(PRIVATE_TAG, '[redacted]');
  if (!out.replace(/\[redacted\]/gi, '').trim()) return '';
  out = core.stripInjectedContext(out);
  if (!out) return '';
  out = core.redactSecrets(out, token).trim();
  if (out.length > MAX_TURN_CHARS) out = `${out.slice(0, MAX_TURN_CHARS - 1)}…`;
  return out;
}

function promptFiles(dir) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names
    .filter((name) => name.endsWith('.json') && !name.startsWith('.'))
    .sort()
    .map((name) => path.join(dir, name));
}

function readRecord(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_RECORD_BYTES) return null;
    const parsed = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || typeof parsed.text !== 'string' || !parsed.text) return null;
    return {
      file,
      text: parsed.text,
      promptId: typeof parsed.promptId === 'string' ? parsed.promptId : '',
      createdAt: Number.isFinite(parsed.createdAt) ? parsed.createdAt : 0,
      size: st.size,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already closed */ } }
  }
}

function readRecords(dir) {
  return promptFiles(dir).map(readRecord).filter(Boolean);
}

function removePath(target) {
  try {
    const st = fs.lstatSync(target);
    if (st.isDirectory() && !st.isSymbolicLink()) fs.rmSync(target, { recursive: true, force: true });
    else fs.unlinkSync(target);
    return true;
  } catch {
    return false;
  }
}

/** Oldest prompt files beyond the per-session count/byte caps are removed. Corrupt files go first: a record readRecord cannot parse would otherwise sit invisible to every cap forever. */
function pruneSession(dir) {
  const valid = new Set();
  const records = [];
  for (const file of promptFiles(dir)) {
    const record = readRecord(file);
    if (record) {
      valid.add(file);
      records.push(record);
    }
  }
  for (const file of promptFiles(dir)) {
    if (!valid.has(file)) removePath(file);
  }
  let total = records.reduce((n, record) => n + record.size, 0);
  let excess = records.length - MAX_TURNS_PER_SESSION;
  for (const record of records) {
    if (excess <= 0 && total <= MAX_SESSION_BYTES) break;
    if (removePath(record.file)) {
      excess -= 1;
      total -= record.size;
    }
  }
}

function dirSize(dir) {
  let total = 0;
  for (const file of promptFiles(dir)) {
    try { total += fs.lstatSync(file).size; } catch { /* vanished */ }
  }
  return total;
}

/** Bounds abandoned sessions by age, count and total bytes. Entries that are not directories are removed only inside this dedicated root. */
function sweepOrphans(cacheDir = core.CACHE_DIR, now = Date.now()) {
  const root = storeRoot(cacheDir);
  if (!ensurePrivateDir(root)) return { removed: 0 };
  let names;
  try { names = fs.readdirSync(root); } catch { return { removed: 0 }; }
  const entries = [];
  let total = 0;
  let removed = 0;
  for (const name of names) {
    const target = path.join(root, name);
    let st;
    try { st = fs.lstatSync(target); } catch { continue; }
    const mtime = st.mtimeMs || 0;
    const size = st.isDirectory() && !st.isSymbolicLink() ? dirSize(target) : 0;
    const expired = !mtime || now - mtime > ORPHAN_TTL_MS;
    if (expired || !st.isDirectory() || st.isSymbolicLink()) {
      if (removePath(target)) removed += 1;
      continue;
    }
    entries.push({ target, mtime, size });
    total += size;
  }
  entries.sort((a, b) => a.mtime - b.mtime || a.target.localeCompare(b.target));
  let excess = entries.length - MAX_SESSIONS;
  for (const entry of entries) {
    if (excess <= 0 && total <= MAX_TOTAL_BYTES) break;
    if (removePath(entry.target)) {
      excess -= 1;
      total -= entry.size;
      removed += 1;
    }
  }
  return { removed };
}

/** True when a prompt with this rotating Devin prompt_id is already stored. */
function hasPromptId(records, promptId) {
  return Boolean(promptId) && records.some((record) => record.promptId === promptId);
}

/**
 * Stores one already-validated prompt. Returns a small reason object and never
 * throws: a local persistence problem must not interrupt every user prompt.
 */
function appendPrompt({
  sessionId,
  promptId = '',
  text,
  token,
  cacheDir = core.CACHE_DIR,
  now = Date.now(),
}) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) return { stored: false, reason: 'missing-session' };
  if (typeof text !== 'string' || !text.trim()) return { stored: false, reason: 'empty' };
  const clean = sanitizePrompt(text, token);
  if (!clean) return { stored: false, reason: 'stripped' };
  const root = storeRoot(cacheDir);
  const dir = sessionDir(sessionId, cacheDir);
  if (!dir || !ensurePrivateDir(root) || !ensurePrivateDir(dir)) return { stored: false, reason: 'unwritable' };

  const existing = readRecords(dir);
  if (hasPromptId(existing, promptId)) return { stored: false, reason: 'duplicate-prompt-id' };

  const idPart = safeComponent(promptId || sha1(`${now}:${clean}`), 'prompt');
  const stamp = String(now).padStart(15, '0');
  const random = crypto.randomBytes(4).toString('hex');
  const final = path.join(dir, `${stamp}-${process.pid}-${random}-${idPart}.json`);
  const tmp = path.join(dir, `.tmp-${process.pid}-${random}`);
  const body = JSON.stringify({ createdAt: now, promptId: typeof promptId === 'string' ? promptId : '', text: clean });
  let fd;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
    fs.writeSync(fd, body);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, final);
    try { fs.chmodSync(final, 0o600); } catch { /* best effort */ }
  } catch {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already closed */ } }
    try { fs.unlinkSync(tmp); } catch { /* never created */ }
    return { stored: false, reason: 'write-failed' };
  }
  pruneSession(dir);
  sweepOrphans(cacheDir, now);
  return { stored: true, file: final, text: clean };
}

/** Sanitized prompt texts oldest first. Corrupt files are ignored rather than making capture fail. */
function readPrompts(sessionId, cacheDir = core.CACHE_DIR) {
  const dir = sessionDir(sessionId, cacheDir);
  if (!dir) return [];
  const seen = new Set();
  const out = [];
  for (const record of readRecords(dir)) {
    if (record.promptId) {
      if (seen.has(record.promptId)) continue;
      seen.add(record.promptId);
    }
    out.push(record.text);
  }
  return out.slice(-MAX_TURNS_PER_SESSION);
}

/** Removes the session's prompt files after SessionEnd has handed them to the capture pipeline. */
function clearPrompts(sessionId, cacheDir = core.CACHE_DIR) {
  const dir = sessionDir(sessionId, cacheDir);
  if (!dir) return false;
  return removePath(dir);
}

/**
 * Removes the whole prompt store, for uninstall. A symlinked root is removed
 * as a link — never traversed — matching the rest of the module's contract.
 * Returns what happened instead of throwing: uninstall must report, not die.
 */
function removeStoreTree(cacheDir = core.CACHE_DIR) {
  const root = storeRoot(cacheDir);
  try { fs.lstatSync(root); } catch { return { removed: false, reason: 'absent' }; }
  return removePath(root) ? { removed: true } : { removed: false, reason: 'error' };
}

module.exports = {
  STORE_DIR_NAME,
  MAX_TURNS_PER_SESSION,
  MAX_TURN_CHARS,
  MAX_RECORD_BYTES,
  MAX_SESSION_BYTES,
  MAX_SESSIONS,
  MAX_TOTAL_BYTES,
  ORPHAN_TTL_MS,
  sanitizePrompt,
  appendPrompt,
  readPrompts,
  clearPrompts,
  sweepOrphans,
  removeStoreTree,
  sessionDir,
  storeRoot,
};

// `node prompt-store.js --remove-store` is the uninstall path shared by both
// installers: plaintext prompts must not outlive the integration they were
// staged for. The exit code tells the installer whether to warn.
if (require.main === module) {
  if (process.argv[2] === '--remove-store') {
    const result = removeStoreTree();
    if (!result.removed && result.reason !== 'absent') {
      console.error(`[Second Brain] could not remove the local prompt store; delete ${storeRoot()} manually.`);
      process.exit(1);
    }
    process.exit(0);
  }
  console.error('usage: node prompt-store.js --remove-store');
  process.exit(2);
}
