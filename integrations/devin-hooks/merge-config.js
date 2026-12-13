#!/usr/bin/env node
'use strict';
// Strict-JSON merge of the Devin user config's nested hooks object.
//
// Devin documents JSONC for its configuration files. This installer does not
// silently strip comments or trailing commas: if the existing file is not
// strict JSON it refuses the write and tells the user to configure manually.
// When the file is strict JSON, every unrelated key, event, matcher object and
// inner hook command is preserved. Only command objects that point into this
// integration's own devin-hooks directory are replaced or removed.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MANAGED_EVENTS = ['SessionStart', 'UserPromptSubmit', 'SessionEnd'];
const SCRIPT_TIMEOUTS = {
  'session-start.js': 10,
  'user-prompt.js': 2,
  // SessionEnd's own worst case is sequential: git remote lookup (2 s), spool
  // flush (3 s), the rare uncached /health check (5 s) and the capture POST
  // (20 s) — 30 s before Node startup and stdin parsing, so a 30 s timeout
  // could kill a slow-but-successful upload before it is even spooled.
  'session-end.js': 45,
};
const SCRIPT_NAMES = Object.keys(SCRIPT_TIMEOUTS);

function resolveUserConfigFile(env = process.env, platform = process.platform, home = os.homedir()) {
  if (platform === 'win32') {
    const base = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(base, 'devin', 'config.json');
  }
  const base = env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(base, 'devin', 'config.json');
}

function normalizePathForCommand(file) {
  return String(file).replace(/\\/g, '/');
}

function quoteCommandPath(file) {
  const normalized = normalizePathForCommand(file);
  if (process.platform === 'win32') {
    // cmd.exe offers no way to escape a double quote inside a quoted string,
    // but no Windows path may contain one — so double quotes alone are correct
    // for every legal path. (A `%` in the path remains significant to cmd.exe;
    // no quoting style can prevent that, so it is not handled here.)
    return `"${normalized}"`;
  }
  // POSIX shells: single quotes are the only quoting with no expansion at
  // all — inside double quotes `$`, backticks and `\` would stay significant.
  return `'${normalized.replace(/'/g, "'\\''")}'`;
}

// SECOND_BRAIN_NODE names an absolute node binary for a computer where node is
// not on PATH (the desktop app's private runtime). Unset = a bare `node`.
//
// On Windows a plain absolute path (what the desktop app registers: its
// sb-node.exe launcher, in a folder with no spaces) is written bare. A quoted
// word at the start of a command is a parse error in PowerShell, which a host
// may run hooks in, while a bare path runs the same in Git Bash, PowerShell and
// cmd. Any other path stays quoted, as before.
const BARE_WINDOWS_PATH = /^[A-Za-z]:\/[A-Za-z0-9_.\/~-]+$/;

function nodeCommand(env = process.env, platform = process.platform) {
  const node = env.SECOND_BRAIN_NODE;
  if (!node) return 'node';
  if (platform === 'win32') {
    const normalized = normalizePathForCommand(node);
    return BARE_WINDOWS_PATH.test(normalized) ? normalized : `"${normalized}"`;
  }
  return quoteCommandPath(node);
}

function hookCommand(hooksDir, script) {
  const dir = normalizePathForCommand(hooksDir).replace(/\/+$/, '');
  return `${nodeCommand()} ${quoteCommandPath(`${dir}/${script}`)}`;
}

function managedEntries(hooksDir) {
  const entry = (script) => ({
    matcher: '',
    hooks: [{ type: 'command', command: hookCommand(hooksDir, script), timeout: SCRIPT_TIMEOUTS[script] }],
  });
  return {
    SessionStart: entry('session-start.js'),
    UserPromptSubmit: entry('user-prompt.js'),
    SessionEnd: entry('session-end.js'),
  };
}

function isOurCommand(command) {
  if (typeof command !== 'string') return false;
  const normalized = command.replace(/\\/g, '/');
  return SCRIPT_NAMES.some((script) => normalized.includes(`/devin-hooks/${script}`));
}

/**
 * Removes only our inner command objects. A matcher object that mixes user
 * hooks with ours survives with the user hooks intact; an object containing
 * only our commands disappears.
 */
function removeOurHooks(entries) {
  if (!Array.isArray(entries)) return [];
  const out = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !Array.isArray(entry.hooks)) {
      out.push(entry);
      continue;
    }
    const kept = entry.hooks.filter((hook) => !isOurCommand(hook && hook.command));
    if (kept.length) out.push(kept.length === entry.hooks.length ? entry : { ...entry, hooks: kept });
  }
  return out;
}

class MergeConfigError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

/** Returns a new config object; the input is never mutated. */
function mergeConfig(config, hooksDir, mode = 'install') {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new MergeConfigError('expected a JSON object at the top level', 'not-object');
  }
  if (config.hooks !== undefined && (!config.hooks || typeof config.hooks !== 'object' || Array.isArray(config.hooks))) {
    throw new MergeConfigError('expected the "hooks" key to be an object', 'invalid-hooks');
  }

  const next = { ...config };
  const hooks = { ...(config.hooks || {}) };
  const entriesFor = managedEntries(hooksDir);
  for (const event of MANAGED_EVENTS) {
    const existing = hooks[event];
    if (existing !== undefined && !Array.isArray(existing)) {
      throw new MergeConfigError(`expected hooks.${event} to be an array`, 'invalid-event');
    }
    const filtered = removeOurHooks(existing);
    if (mode !== 'uninstall') filtered.push(entriesFor[event]);
    if (filtered.length) hooks[event] = filtered;
    else delete hooks[event];
  }
  if (Object.keys(hooks).length) next.hooks = hooks;
  else delete next.hooks;
  return next;
}

function readStrictConfig(file) {
  if (!fs.existsSync(file)) return {};
  const raw = fs.readFileSync(file, 'utf8');
  if (!raw.trim()) return {};
  try {
    // Notepad and Windows PowerShell 5.1 save UTF-8 with a byte-order mark.
    return JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (e) {
    throw new MergeConfigError(
      `it is not valid strict JSON (${e.message}). Devin configuration supports comments and trailing commas, but this installer will not rewrite or discard them. Add the hook entries manually, or remove the JSONC syntax and re-run.`,
      'not-strict-json',
    );
  }
}

function writeMergedConfig({ file, hooksDir, mode }) {
  // Dotfiles-style symlinks are resolved to their target: a rename over the
  // symlink itself would silently replace the link with a regular file.
  let target = file;
  try {
    if (fs.lstatSync(file).isSymbolicLink()) target = fs.realpathSync(file);
  } catch { /* a missing config is fine — it is created below */ }
  const config = readStrictConfig(target);
  const next = mergeConfig(config, hooksDir, mode);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (fs.existsSync(target)) fs.copyFileSync(target, `${target}.bak-${Date.now()}`);
  // The rename replaces the file wholesale, so the temporary one must carry
  // the original's permissions: a config the user keeps owner-only (0600)
  // would otherwise come back world-readable (0644) after every install.
  let originalMode;
  try { originalMode = fs.statSync(target).mode & 0o777; } catch { /* a new config gets the umask default */ }
  const tmp = `${target}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', originalMode !== undefined ? { mode: originalMode } : undefined);
  // The mode in the write options only applies at creation; a leftover temp
  // from an interrupted earlier run of this same process would keep its bits.
  if (originalMode !== undefined) {
    try { fs.chmodSync(tmp, originalMode); } catch { /* modes do not exist on every filesystem */ }
  }
  fs.renameSync(tmp, target);
  return next;
}

function parseArgs(argv) {
  const out = { mode: 'install' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--file') out.file = argv[++i];
    else if (arg === '--hooks-dir') out.hooksDir = argv[++i];
    else if (arg === '--mode') out.mode = argv[++i];
    else if (arg === '--uninstall') out.mode = 'uninstall';
    else if (arg === '--install') out.mode = 'install';
    else throw new MergeConfigError(`unknown argument: ${arg}`, 'usage');
  }
  if (!out.hooksDir) throw new MergeConfigError('usage: node merge-config.js --hooks-dir <dir> [--file <config.json>] [--mode install|uninstall]', 'usage');
  if (!out.file) out.file = resolveUserConfigFile();
  if (out.mode !== 'install' && out.mode !== 'uninstall') throw new MergeConfigError('--mode must be install or uninstall', 'usage');
  return out;
}

function main(argv = process.argv.slice(2)) {
  let file = '';
  try {
    const args = parseArgs(argv);
    file = args.file;
    writeMergedConfig(args);
    console.log(`${args.mode === 'uninstall' ? 'Removed Second Brain hooks from' : 'Updated'} ${args.file}`);
  } catch (e) {
    const target = file || 'Devin configuration';
    if (e instanceof MergeConfigError) {
      console.error(`Refusing to touch ${target}: ${e.message}`);
      process.exit(e.code === 'usage' ? 2 : 1);
    }
    console.error(`Refusing to touch ${target}: ${e?.message ?? e}`);
    process.exit(1);
  }
}

module.exports = {
  MANAGED_EVENTS,
  SCRIPT_TIMEOUTS,
  resolveUserConfigFile,
  hookCommand,
  nodeCommand,
  isOurCommand,
  removeOurHooks,
  mergeConfig,
  readStrictConfig,
  writeMergedConfig,
  parseArgs,
  main,
  MergeConfigError,
};

if (require.main === module) main();
