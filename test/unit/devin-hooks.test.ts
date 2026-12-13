import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cleanTemp } from "../helpers/tmp";

afterEach(cleanTemp);

const start = require("../../integrations/devin-hooks/session-start.js");
const promptHook = require("../../integrations/devin-hooks/user-prompt.js");
const end = require("../../integrations/devin-hooks/session-end.js");
const store = require("../../integrations/devin-hooks/prompt-store.js");
const merge = require("../../integrations/devin-hooks/merge-config.js");

const HOOKS_DIR = resolve(import.meta.dirname, "../../integrations/devin-hooks");
const tmp = () => mkdtempSync(join(tmpdir(), "sb-devin-hooks-"));
const credsEnv = { SECOND_BRAIN_URL: "https://w.example", SECOND_BRAIN_TOKEN: "test-token" };

describe("session-start normalization and output", () => {
  it("reads session_id/source and gives DEVIN_PROJECT_DIR precedence over payload cwd", () => {
    expect(start.normalizeStartEvent(
      { session_id: "s1", source: "startup", cwd: "/payload" },
      { DEVIN_PROJECT_DIR: "/project" },
    )).toEqual({ sessionId: "s1", cwd: "/project", source: "startup" });
  });

  it("falls back to payload cwd, then process.cwd, and defaults source to startup", () => {
    expect(start.normalizeStartEvent({ session_id: "s1", cwd: "/payload" }, {}).cwd).toBe("/payload");
    expect(start.normalizeStartEvent({}, {}).cwd).toBe(process.cwd());
    expect(start.normalizeStartEvent({}, {}).source).toBe("startup");
    expect(start.normalizeStartEvent(null, {})).toEqual({ sessionId: "", cwd: process.cwd(), source: "startup" });
  });

  it("emits Devin's nested hookSpecificOutput shape and nothing for empty text", () => {
    const write = process.stdout.write.bind(process.stdout);
    let printed = "";
    process.stdout.write = (chunk: string) => { printed += String(chunk); return true; };
    try {
      expect(start.emitAdditionalContext("remember this")).toBe(true);
      expect(start.emitAdditionalContext("")).toBe(false);
    } finally {
      process.stdout.write = write;
    }
    const lines = printed.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toEqual({
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "remember this" },
    });
  });
});

describe("user-prompt normalization", () => {
  it("reads the documented prompt/session/prompt id fields", () => {
    expect(promptHook.normalizePromptEvent(
      { session_id: "s1", prompt_id: "p1", prompt: "hello", cwd: "/payload" },
      { DEVIN_PROJECT_DIR: "/project" },
    )).toEqual({ sessionId: "s1", promptId: "p1", prompt: "hello", cwd: "/project" });
  });

  it("tolerates missing and malformed values", () => {
    expect(promptHook.normalizePromptEvent(null, {})).toMatchObject({ sessionId: "", promptId: "", prompt: "" });
    expect(promptHook.normalizePromptEvent({ session_id: 4, prompt_id: 2, prompt: 3 }, {}).prompt).toBe("");
  });
});

describe("session-end normalization", () => {
  it("reads reason as opaque metadata and uses DEVIN_PROJECT_DIR first", () => {
    expect(end.normalizeEndEvent(
      { session_id: "s1", reason: "complete", cwd: "/payload" },
      { DEVIN_PROJECT_DIR: "/project" },
    )).toEqual({ sessionId: "s1", reason: "complete", cwd: "/project" });
  });
});

describe("prompt-store sanitization", () => {
  it("redacts high-confidence secrets and the configured token before writing", () => {
    const clean = store.sanitizePrompt("token is test-token and key sk-abcdef1234567890ABCDEF", "test-token");
    expect(clean).not.toContain("test-token");
    expect(clean).not.toContain("sk-abcdef1234567890ABCDEF");
    expect(clean).toContain("[redacted]");
  });

  it("drops wrapper/instruction-file-injected text entirely", () => {
    expect(store.sanitizePrompt("<user_query>hello</user_query>", "token")).toBe("");
    expect(store.sanitizePrompt("# AGENTS.md instructions for /x\nuse this", "token")).toBe("");
  });

  it("removes private blocks before deciding whether anything remains", () => {
    expect(store.sanitizePrompt("before <private>secret</private> after", "token")).toBe("before [redacted] after");
    expect(store.sanitizePrompt("<private>secret</private>", "token")).toBe("");
  });

  it("caps one very long turn", () => {
    const clean = store.sanitizePrompt("x".repeat(store.MAX_TURN_CHARS + 100), "token");
    expect(clean.length).toBe(store.MAX_TURN_CHARS);
    expect(clean.endsWith("…")).toBe(true);
  });
});

describe("prompt-store persistence", () => {
  it("stores prompts oldest-first, dedupes prompt_id, and clears one session", () => {
    const cacheDir = tmp();
    for (let i = 1; i <= 3; i++) {
      const result = store.appendPrompt({ sessionId: "s1", promptId: `p${i}`, text: `turn ${i}`, token: "token", cacheDir, now: 1000 + i });
      expect(result.stored).toBe(true);
    }
    expect(store.appendPrompt({ sessionId: "s1", promptId: "p2", text: "duplicate", token: "token", cacheDir, now: 1004 }).reason)
      .toBe("duplicate-prompt-id");
    expect(store.readPrompts("s1", cacheDir)).toEqual(["turn 1", "turn 2", "turn 3"]);
    expect(store.clearPrompts("s1", cacheDir)).toBe(true);
    expect(store.readPrompts("s1", cacheDir)).toEqual([]);
  });

  it("stores redacted text, never the original secret", () => {
    const cacheDir = tmp();
    const result = store.appendPrompt({ sessionId: "s1", promptId: "p1", text: "use test-token here", token: "test-token", cacheDir, now: 1 });
    expect(result.stored).toBe(true);
    const raw = readFileSync(result.file, "utf8");
    expect(raw).not.toContain("use test-token here");
    expect(raw).toContain("[redacted]");
  });

  it("keeps only the bounded number of turns per session", () => {
    const cacheDir = tmp();
    for (let i = 1; i <= store.MAX_TURNS_PER_SESSION + 3; i++) {
      store.appendPrompt({ sessionId: "s1", promptId: `p${i}`, text: `turn ${i}`, token: "token", cacheDir, now: i });
    }
    expect(store.readPrompts("s1", cacheDir)).toEqual(["turn 4", "turn 5", "turn 6", "turn 7", "turn 8", "turn 9"]);
  });

  it("ignores corrupt records instead of throwing", () => {
    const cacheDir = tmp();
    store.appendPrompt({ sessionId: "s1", promptId: "p1", text: "good turn", token: "token", cacheDir, now: 1 });
    const dir = store.sessionDir("s1", cacheDir);
    writeFileSync(join(dir, "999999999999999-0-corrupt.json"), "not json");
    expect(store.readPrompts("s1", cacheDir)).toEqual(["good turn"]);
  });

  it("reads back a long non-ASCII prompt it accepted at write time", () => {
    const cacheDir = tmp();
    // 4500 CJK characters serialize to ~13.5 KB of UTF-8 — legitimate input
    // under the 8000-character turn cap that a byte-mismatched read ceiling
    // used to drop silently.
    const cjk = "夜".repeat(4500);
    const stored = store.appendPrompt({ sessionId: "s1", promptId: "p1", text: cjk, token: "token", cacheDir, now: 1 });
    expect(stored.stored).toBe(true);
    expect(store.readPrompts("s1", cacheDir)).toEqual([cjk]);
    // Non-BMP characters (surrogate pairs) must round-trip too.
    const emoji = "🧠".repeat(3000);
    store.appendPrompt({ sessionId: "s1", promptId: "p2", text: emoji, token: "token", cacheDir, now: 2 });
    expect(store.readPrompts("s1", cacheDir)).toEqual([cjk, emoji]);
  });

  it("pruning removes corrupt files instead of leaving them invisible to every cap", () => {
    const cacheDir = tmp();
    store.appendPrompt({ sessionId: "s1", promptId: "p1", text: "good turn", token: "token", cacheDir, now: 1 });
    const dir = store.sessionDir("s1", cacheDir);
    const corrupt = join(dir, "999999999999999-0-corrupt.json");
    writeFileSync(corrupt, "not json");
    // A second append prunes the session; the corrupt file must not survive it.
    store.appendPrompt({ sessionId: "s1", promptId: "p2", text: "another turn", token: "token", cacheDir, now: 2 });
    expect(existsSync(corrupt)).toBe(false);
    expect(store.readPrompts("s1", cacheDir)).toEqual(["good turn", "another turn"]);
  });

  it("rejects missing session ids and empty/stripped prompts", () => {
    const cacheDir = tmp();
    expect(store.appendPrompt({ sessionId: "", promptId: "p", text: "hello", token: "token", cacheDir }).reason).toBe("missing-session");
    expect(store.appendPrompt({ sessionId: "s", promptId: "p", text: "", token: "token", cacheDir }).reason).toBe("empty");
    expect(store.appendPrompt({ sessionId: "s", promptId: "p", text: "<tag>injected</tag>", token: "token", cacheDir }).reason).toBe("stripped");
  });

  it("sanitizes hostile session ids into a path inside the dedicated store root", () => {
    const cacheDir = tmp();
    const result = store.appendPrompt({ sessionId: "../../..//evil//..", promptId: "p", text: "hello", token: "token", cacheDir });
    expect(result.stored).toBe(true);
    expect(result.file).toContain(store.storeRoot(cacheDir));
    expect(result.file).not.toContain("../");
  });

  it("sweeps expired orphaned session directories", () => {
    const cacheDir = tmp();
    store.appendPrompt({ sessionId: "old", promptId: "p", text: "hello", token: "token", cacheDir, now: 1 });
    const dir = store.sessionDir("old", cacheDir);
    const oldTime = new Date(Date.now() - store.ORPHAN_TTL_MS - 1000);
    utimesSync(dir, oldTime, oldTime);
    const result = store.sweepOrphans(cacheDir, Date.now());
    expect(result.removed).toBeGreaterThanOrEqual(1);
    expect(existsSync(dir)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("uses owner-only permissions", () => {
    const cacheDir = tmp();
    const result = store.appendPrompt({ sessionId: "s1", promptId: "p", text: "hello", token: "token", cacheDir });
    expect(statSync(store.storeRoot(cacheDir)).mode & 0o777).toBe(0o700);
    expect(statSync(result.file).mode & 0o777).toBe(0o600);
  });
});

describe("prompt-store lifecycle beyond the per-turn hook", () => {
  it("session start sweeps orphans even when capture is disabled", async () => {
    const cacheDir = tmp();
    store.appendPrompt({ sessionId: "old", promptId: "p", text: "hello", token: "token", cacheDir, now: 1 });
    const dir = store.sessionDir("old", cacheDir);
    const oldTime = new Date(Date.now() - store.ORPHAN_TTL_MS - 1000);
    utimesSync(dir, oldTime, oldTime);
    await start.runSessionStart({ session_id: "s-new" }, {
      env: { SECOND_BRAIN_HOOK_CAPTURE_DEVIN: "0", SECOND_BRAIN_URL: "", SECOND_BRAIN_TOKEN: "" },
      cacheDir,
    });
    expect(existsSync(dir)).toBe(false);
  });

  it("removeStoreTree deletes the whole store and tolerates its absence", () => {
    const cacheDir = tmp();
    expect(store.removeStoreTree(cacheDir)).toEqual({ removed: false, reason: "absent" });
    store.appendPrompt({ sessionId: "s1", promptId: "p", text: "hello", token: "token", cacheDir, now: 1 });
    expect(store.removeStoreTree(cacheDir)).toEqual({ removed: true });
    expect(existsSync(store.storeRoot(cacheDir))).toBe(false);
  });
});

describe("session-end capture flow", () => {
  const turnA = "Please move the nightly digest onto its own cron trigger and keep a log line whenever it stops early on a busy day.";
  const turnB = "Also cap it at twenty entries per run so it never runs away, and cover that cap with a quick regression test.";
  const stageTurns = (cacheDir: string, sessionId: string) => {
    store.appendPrompt({ sessionId, promptId: "p1", text: turnA, token: "test-token", cacheDir, now: 1 });
    store.appendPrompt({ sessionId, promptId: "p2", text: turnB, token: "test-token", cacheDir, now: 2 });
  };
  const withStubFetch = async <T,>(run: () => Promise<T>): Promise<T> => {
    const realFetch = global.fetch;
    // @ts-expect-error test stub
    global.fetch = async (url: string) => {
      const u = new URL(String(url));
      if (u.pathname === "/health") return new Response(JSON.stringify({ ok: true, version: "4.0.0" }), { status: 200 });
      if (u.pathname === "/capture") return new Response(JSON.stringify({ ok: true }), { status: 200 });
      throw new Error("unreachable");
    };
    try { return await run(); } finally { global.fetch = realFetch; }
  };

  it("removes the local prompt store after a successful capture", async () => {
    const cacheDir = tmp();
    stageTurns(cacheDir, "s-cap");
    const dir = store.sessionDir("s-cap", cacheDir) as string;
    expect(existsSync(dir)).toBe(true);
    const result = await withStubFetch(() => end.runSessionEnd({ session_id: "s-cap" }, { env: credsEnv, cacheDir }));
    expect(result).toMatchObject({ sent: true });
    expect(store.readPrompts("s-cap", cacheDir)).toEqual([]);
    expect(existsSync(dir)).toBe(false);
  });

  it("removes the store even when the capture never leaves the machine", async () => {
    const cacheDir = tmp();
    stageTurns(cacheDir, "s-no-creds");
    await end.runSessionEnd({ session_id: "s-no-creds" }, { env: {}, configPath: join(cacheDir, "missing.json"), cacheDir });
    expect(store.readPrompts("s-no-creds", cacheDir)).toEqual([]);
  });

  it("does not capture when only turns too old for the documented window are substantial", async () => {
    const cacheDir = tmp();
    // Four substantial turns followed by a thin tail. The store keeps them
    // all, but Devin's documented capture is the last few user turns, and
    // inside that window there is not enough conversation — so nothing may be
    // uploaded even though the full list would pass the shared gate.
    const substantial = "x".repeat(120);
    for (let i = 1; i <= 4; i++) {
      store.appendPrompt({ sessionId: "s-thin", promptId: `p${i}`, text: substantial, token: "test-token", cacheDir, now: i });
    }
    store.appendPrompt({ sessionId: "s-thin", promptId: "p5", text: "ok", token: "test-token", cacheDir, now: 5 });
    store.appendPrompt({ sessionId: "s-thin", promptId: "p6", text: "ok", token: "test-token", cacheDir, now: 6 });
    let capturePosts = 0;
    const realFetch = global.fetch;
    // @ts-expect-error test stub
    global.fetch = async (url: string) => {
      const u = new URL(String(url));
      if (u.pathname === "/health") return new Response(JSON.stringify({ ok: true, version: "4.0.0" }), { status: 200 });
      if (u.pathname === "/capture") { capturePosts++; return new Response(JSON.stringify({ ok: true }), { status: 200 }); }
      throw new Error("unreachable");
    };
    let result;
    try { result = await end.runSessionEnd({ session_id: "s-thin" }, { env: credsEnv, cacheDir }); }
    finally { global.fetch = realFetch; }
    expect(result).toMatchObject({ sent: false, reason: "below-threshold" });
    expect(capturePosts).toBe(0);
  });
});

describe("user-prompt hook behavior", () => {
  it("stores a sanitized prompt with no network and no stdout output path", () => {
    const cacheDir = tmp();
    const calls: unknown[] = [];
    const realFetch = global.fetch;
    global.fetch = ((...args: unknown[]) => { calls.push(args); throw new Error("network forbidden"); }) as typeof fetch;
    try {
      const result = promptHook.runUserPrompt(
        { session_id: "s1", prompt_id: "p1", prompt: "remember this local turn" },
        { env: credsEnv, cacheDir },
      );
      expect(result.stored).toBe(true);
    } finally {
      global.fetch = realFetch;
    }
    expect(calls).toEqual([]);
    expect(store.readPrompts("s1", cacheDir)).toEqual(["remember this local turn"]);
  });

  it("does nothing without credentials or when capture is disabled", () => {
    const cacheDir = tmp();
    // Point at a config file that does not exist, so a developer's real
    // ~/.config/second-brain/config.json cannot supply credentials here.
    const configPath = join(cacheDir, "missing-config.json");
    expect(promptHook.runUserPrompt({ session_id: "s", prompt_id: "p", prompt: "hello" }, { env: {}, cacheDir, configPath }).reason).toBe("no-credentials");
    expect(promptHook.runUserPrompt(
      { session_id: "s", prompt_id: "p", prompt: "hello" },
      { env: { ...credsEnv, SECOND_BRAIN_HOOK_CAPTURE_DEVIN: "0" }, cacheDir },
    ).reason).toBe("disabled");
    expect(store.readPrompts("s", cacheDir)).toEqual([]);
  });
});

describe("merge-config", () => {
  const entryCommands = (config: any, event: string) => config.hooks[event].flatMap((entry: any) => entry.hooks.map((hook: any) => hook.command));

  it("writes the documented nested shape under top-level hooks, with timeouts in seconds", () => {
    const merged = merge.mergeConfig({}, HOOKS_DIR, "install");
    expect(Object.keys(merged)).toEqual(["hooks"]);
    for (const event of ["SessionStart", "UserPromptSubmit", "SessionEnd"]) {
      expect(merged.hooks[event]).toHaveLength(1);
      expect(merged.hooks[event][0].matcher).toBe("");
      expect(merged.hooks[event][0].hooks[0].type).toBe("command");
    }
    expect(merged.hooks.SessionStart[0].hooks[0].timeout).toBe(10);
    expect(merged.hooks.UserPromptSubmit[0].hooks[0].timeout).toBe(2);
    expect(merged.hooks.SessionEnd[0].hooks[0].timeout).toBe(45);
    // quoteCommandPath quotes for the shell the hook runs under: double quotes
    // on Windows, single quotes on POSIX.
    const quoted = process.platform === "win32"
      ? /node ".*\/devin-hooks\/session-start\.js"$/
      : /node '.*\/devin-hooks\/session-start\.js'$/;
    expect(entryCommands(merged, "SessionStart")[0]).toMatch(quoted);
  });

  it("preserves unrelated hooks and mixed user commands inside one matcher object", () => {
    const existing = {
      read_config_from: { claude: false },
      hooks: {
        PostToolUse: [{ matcher: "exec", hooks: [{ type: "command", command: "echo keep-post" }] }],
        Stop: [{ matcher: "", hooks: [{ type: "command", command: "echo keep-stop" }] }],
        SessionStart: [{
          matcher: "",
          hooks: [
            { type: "command", command: `node "${HOOKS_DIR.replace(/\\/g, "/")}/session-start.js"` },
            { type: "command", command: "echo user-hook" },
          ],
        }],
      },
    };
    const merged = merge.mergeConfig(existing, HOOKS_DIR, "install");
    expect(merged.read_config_from).toEqual({ claude: false });
    expect(merged.hooks.PostToolUse[0].hooks[0].command).toBe("echo keep-post");
    expect(merged.hooks.Stop[0].hooks[0].command).toBe("echo keep-stop");
    const commands = entryCommands(merged, "SessionStart");
    expect(commands.filter((command: string) => command === "echo user-hook")).toHaveLength(1);
    expect(commands.filter((command: string) => command.includes("/devin-hooks/session-start.js"))).toHaveLength(1);
  });

  it("is idempotent and uninstall removes only our commands", () => {
    const once = merge.mergeConfig({}, HOOKS_DIR, "install");
    const twice = merge.mergeConfig(once, HOOKS_DIR, "install");
    expect(entryCommands(twice, "SessionStart")).toHaveLength(1);
    const removed = merge.mergeConfig({ ...twice, hooks: { ...twice.hooks, Stop: [{ matcher: "", hooks: [{ type: "command", command: "echo keep" }] }] } }, HOOKS_DIR, "uninstall");
    expect(removed.hooks.SessionStart).toBeUndefined();
    expect(removed.hooks.UserPromptSubmit).toBeUndefined();
    expect(removed.hooks.SessionEnd).toBeUndefined();
    expect(removed.hooks.Stop[0].hooks[0].command).toBe("echo keep");
  });

  it("does not mutate its input object", () => {
    const input = { hooks: { SessionStart: [{ matcher: "", hooks: [{ type: "command", command: "echo keep" }] }] } };
    const before = JSON.stringify(input);
    merge.mergeConfig(input, HOOKS_DIR, "install");
    expect(JSON.stringify(input)).toBe(before);
  });

  it("refuses malformed shapes instead of overwriting them", () => {
    expect(() => merge.mergeConfig(null, HOOKS_DIR, "install")).toThrow(/top level/);
    expect(() => merge.mergeConfig({ hooks: [] }, HOOKS_DIR, "install")).toThrow(/hooks/);
    expect(() => merge.mergeConfig({ hooks: { SessionStart: {} } }, HOOKS_DIR, "install")).toThrow(/array/);
  });

  it("writeMergedConfig backs up strict JSON and refuses commented JSONC without touching it", () => {
    const dir = tmp();
    const file = join(dir, "devin", "config.json");
    mkdirSync(join(dir, "devin"), { recursive: true });
    writeFileSync(file, JSON.stringify({ hooks: { Stop: [{ matcher: "", hooks: [{ type: "command", command: "echo keep" }] }] } }));
    merge.writeMergedConfig({ file, hooksDir: HOOKS_DIR, mode: "install" });
    expect(readdirSync(join(dir, "devin")).filter((name) => name.startsWith("config.json.bak-")).length).toBe(1);
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    expect(parsed.hooks.Stop[0].hooks[0].command).toBe("echo keep");
    expect(parsed.hooks.SessionStart).toHaveLength(1);

    const broken = '{\n  // a comment Devin itself accepts\n  "hooks": {},\n}\n';
    writeFileSync(file, broken);
    expect(() => merge.writeMergedConfig({ file, hooksDir: HOOKS_DIR, mode: "install" })).toThrow(/not valid strict JSON/);
    expect(readFileSync(file, "utf8")).toBe(broken);
  });

  it("accepts a config saved with a byte-order mark, as Notepad and PowerShell 5.1 write it", () => {
    const dir = tmp();
    const file = join(dir, "devin", "config.json");
    mkdirSync(join(dir, "devin"), { recursive: true });
    writeFileSync(file, "\uFEFF" + JSON.stringify({ model: "kept", hooks: {} }));
    merge.writeMergedConfig({ file, hooksDir: HOOKS_DIR, mode: "install" });
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    expect(parsed.model).toBe("kept");
    expect(parsed.hooks.SessionStart).toHaveLength(1);
  });

  it("resolves platform config paths with APPDATA and XDG_CONFIG_HOME", () => {
    expect(merge.resolveUserConfigFile({ APPDATA: "C:/Roaming" }, "win32", "C:/Home")).toBe(join("C:/Roaming", "devin", "config.json"));
    expect(merge.resolveUserConfigFile({}, "win32", "C:/Home")).toBe(join("C:/Home", "AppData", "Roaming", "devin", "config.json"));
    expect(merge.resolveUserConfigFile({ XDG_CONFIG_HOME: "/xdg" }, "linux", "/home/u")).toBe(join("/xdg", "devin", "config.json"));
    expect(merge.resolveUserConfigFile({}, "linux", "/home/u")).toBe(join("/home/u", ".config", "devin", "config.json"));
  });

  it("defaults --file to the platform user config instead of erroring out", () => {
    const args = merge.parseArgs(["--hooks-dir", "/hooks"]);
    expect(args.file).toBe(merge.resolveUserConfigFile());
    expect(() => merge.parseArgs([])).toThrow(/usage/);
  });

  it("quotes the hook command for the shell of the machine it runs on", () => {
    const command = merge.hookCommand("/tmp/my hooks", "session-start.js");
    if (process.platform === "win32") {
      expect(command).toBe('node "/tmp/my hooks/session-start.js"');
    } else {
      // POSIX single quotes: nothing inside them expands, and a single quote
      // in the path itself is closed, escaped and reopened.
      expect(command).toBe("node '/tmp/my hooks/session-start.js'");
      expect(merge.hookCommand("/it's/hooks", "session-start.js"))
        .toBe("node '/it'\\''s/hooks/session-start.js'");
    }
    // Whatever the platform, the whole path is inside quotes.
    expect(command.endsWith("'") || command.endsWith('"')).toBe(true);
  });

  it.skipIf(process.platform === "win32")("writeMergedConfig keeps the original file's owner-only permissions", () => {
    const { chmodSync } = require("node:fs");
    const dir = tmp();
    const file = join(dir, "devin", "config.json");
    mkdirSync(join(dir, "devin"), { recursive: true });
    writeFileSync(file, JSON.stringify({ hooks: {} }));
    chmodSync(file, 0o600);
    merge.writeMergedConfig({ file, hooksDir: HOOKS_DIR, mode: "install" });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // Uninstall rewrites the file too, and the bits survive that as well.
    merge.writeMergedConfig({ file, hooksDir: HOOKS_DIR, mode: "uninstall" });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === "win32")("writeMergedConfig writes through a symlinked config to its real target", () => {
    const { symlinkSync, lstatSync } = require("node:fs");
    const dir = tmp();
    const real = join(dir, "real-config.json");
    const link = join(dir, "link-config.json");
    writeFileSync(real, JSON.stringify({ hooks: {} }));
    symlinkSync(real, link);
    merge.writeMergedConfig({ file: link, hooksDir: HOOKS_DIR, mode: "install" });
    // The symlink itself survives as a symlink, and the target got the merge.
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(real, "utf8")).hooks.SessionStart).toHaveLength(1);
  });
});
