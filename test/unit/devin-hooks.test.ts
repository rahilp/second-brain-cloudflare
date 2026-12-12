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
    expect(promptHook.runUserPrompt({ session_id: "s", prompt_id: "p", prompt: "hello" }, { env: {}, cacheDir }).reason).toBe("no-credentials");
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
    expect(merged.hooks.SessionEnd[0].hooks[0].timeout).toBe(30);
    expect(entryCommands(merged, "SessionStart")[0]).toMatch(/node ".*\/devin-hooks\/session-start\.js"$/);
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

  it("resolves platform config paths with APPDATA and XDG_CONFIG_HOME", () => {
    expect(merge.resolveUserConfigFile({ APPDATA: "C:/Roaming" }, "win32", "C:/Home")).toBe(join("C:/Roaming", "devin", "config.json"));
    expect(merge.resolveUserConfigFile({}, "win32", "C:/Home")).toBe(join("C:/Home", "AppData", "Roaming", "devin", "config.json"));
    expect(merge.resolveUserConfigFile({ XDG_CONFIG_HOME: "/xdg" }, "linux", "/home/u")).toBe(join("/xdg", "devin", "config.json"));
    expect(merge.resolveUserConfigFile({}, "linux", "/home/u")).toBe(join("/home/u", ".config", "devin", "config.json"));
  });
});
