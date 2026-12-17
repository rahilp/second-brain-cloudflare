import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, statSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cleanTemp } from "../helpers/tmp";
import { privateNode, PATH_WITHOUT_TEST_NODE } from "../helpers/private-node";

afterEach(cleanTemp);

const HOOKS = resolve(import.meta.dirname, "../../integrations/devin-hooks");
const hasBash = process.platform !== "win32" && spawnSync("bash", ["--version"]).status === 0;
const hasPowerShell = process.platform === "win32" && spawnSync("powershell", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.Major"]).status === 0;
const forward = (value: string) => value.replace(/\\/g, "/");

function expectShape(config: any) {
  expect(config.hooks.SessionStart).toHaveLength(1);
  expect(config.hooks.UserPromptSubmit).toHaveLength(1);
  expect(config.hooks.SessionEnd).toHaveLength(1);
  for (const event of ["SessionStart", "UserPromptSubmit", "SessionEnd"]) {
    expect(config.hooks[event][0].matcher).toBe("");
    expect(config.hooks[event][0].hooks[0].type).toBe("command");
    expect(config.hooks[event][0].hooks[0].command).toContain("/devin-hooks/");
  }
  expect(config.hooks.SessionStart[0].hooks[0].timeout).toBe(10);
  expect(config.hooks.UserPromptSubmit[0].hooks[0].timeout).toBe(2);
  expect(config.hooks.SessionEnd[0].hooks[0].timeout).toBe(45);
}

function mixedExistingConfig() {
  return {
    read_config_from: { claude: false },
    hooks: {
      PostToolUse: [{ matcher: "exec", hooks: [{ type: "command", command: "echo keep-post" }] }],
      Stop: [{ matcher: "", hooks: [{ type: "command", command: "echo keep-stop" }] }],
      SessionStart: [{
        matcher: "",
        hooks: [
          { type: "command", command: `node "${forward(join(HOOKS, "session-start.js"))}"` },
          { type: "command", command: "echo user-hook" },
        ],
      }],
    },
  };
}

describe.skipIf(!hasBash)("integrations/devin-hooks/install.sh", () => {
  let home: string;
  let devinConfig: string;
  let sharedConfig: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sb-devin-install-"));
    devinConfig = join(home, ".config", "devin", "config.json");
    sharedConfig = join(home, ".config", "second-brain", "config.json");
  });

  const run = (args: string[], env: Record<string, string> = {}) =>
    spawnSync("bash", [join(HOOKS, "install.sh"), ...args], {
      env: { PATH: process.env.PATH!, HOME: home, ...env } as unknown as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"], encoding: "utf8",
    });
  const read = () => JSON.parse(readFileSync(devinConfig, "utf8"));

  it("with SECOND_BRAIN_NODE, runs and registers that node, single-quoted, with no node on PATH", () => {
    const node = privateNode(home);
    const r = run(["https://w.example", "tok"], { SECOND_BRAIN_NODE: node, PATH: PATH_WITHOUT_TEST_NODE });
    expect(r.status, r.stderr).toBe(0);
    const c = read();
    for (const [event, script] of [["SessionStart", "session-start.js"], ["UserPromptSubmit", "user-prompt.js"], ["SessionEnd", "session-end.js"]]) {
      expect(c.hooks[event]).toHaveLength(1);
      expect(c.hooks[event][0].hooks[0].command).toBe(`'${node}' '${HOOKS}/${script}'`);
    }
    expect(run(["https://w.example", "tok"]).status).toBe(0);
    expect(read().hooks.SessionStart).toHaveLength(1);
    expect(read().hooks.SessionStart[0].hooks[0].command).toBe(`node '${HOOKS}/session-start.js'`);
  });

  it("writes the three nested hook entries and no token in Devin config", () => {
    const result = run(["https://w.example/", "tok"]);
    expect(result.status, result.stderr).toBe(0);
    const config = read();
    expectShape(config);
    expect(readFileSync(devinConfig, "utf8")).not.toContain("tok");
    expect(JSON.parse(readFileSync(sharedConfig, "utf8"))).toEqual({ workerUrl: "https://w.example", authToken: "tok" });
    if (process.platform !== "win32") expect(statSync(sharedConfig).mode & 0o777).toBe(0o600);
  });

  it("is idempotent", () => {
    expect(run(["https://w.example", "tok"]).status).toBe(0);
    expect(run(["https://w.example", "tok"]).status).toBe(0);
    const config = read();
    expect(config.hooks.SessionStart).toHaveLength(1);
    expect(config.hooks.UserPromptSubmit).toHaveLength(1);
    expect(config.hooks.SessionEnd).toHaveLength(1);
  });

  it("preserves unrelated PostToolUse/Stop hooks and user commands mixed into one matcher object", () => {
    mkdirSync(join(home, ".config", "devin"), { recursive: true });
    writeFileSync(devinConfig, JSON.stringify(mixedExistingConfig()));
    expect(run(["https://w.example", "tok"]).status).toBe(0);
    const config = read();
    expect(config.read_config_from).toEqual({ claude: false });
    expect(config.hooks.PostToolUse[0].hooks[0].command).toBe("echo keep-post");
    expect(config.hooks.Stop[0].hooks[0].command).toBe("echo keep-stop");
    const commands = config.hooks.SessionStart.flatMap((entry: any) => entry.hooks.map((hook: any) => hook.command));
    expect(commands.filter((command: string) => command === "echo user-hook")).toHaveLength(1);
    expect(commands.filter((command: string) => command.includes("/devin-hooks/session-start.js"))).toHaveLength(1);
  });

  it("refuses commented/trailing-comma JSONC and leaves it untouched", () => {
    mkdirSync(join(home, ".config", "devin"), { recursive: true });
    const broken = '{\n  // Devin accepts this comment.\n  "hooks": {},\n}\n';
    writeFileSync(devinConfig, broken);
    const result = run(["https://w.example", "tok"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("not valid strict JSON");
    expect(result.stderr).toContain("will not rewrite or discard");
    expect(readFileSync(devinConfig, "utf8")).toBe(broken);
  });

  it("reuses existing shared credentials when called with no arguments", () => {
    mkdirSync(join(home, ".config", "second-brain"), { recursive: true });
    writeFileSync(sharedConfig, JSON.stringify({ workerUrl: "https://w.example", authToken: "tok" }));
    const result = run([]);
    expect(result.status, result.stderr).toBe(0);
    expectShape(read());
  });

  it("does not silently reuse a malformed credentials file", () => {
    mkdirSync(join(home, ".config", "second-brain"), { recursive: true });
    writeFileSync(sharedConfig, "{ not json");
    // No arguments, no TTY: the installer must not report success on hooks
    // that would never have credentials — it fails the same as a missing file.
    expect(run([]).status).toBe(2);
    // Explicit arguments replace the malformed file instead of merging into it.
    const result = run(["https://w.example", "tok"]);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(sharedConfig, "utf8"))).toEqual({ workerUrl: "https://w.example", authToken: "tok" });
  });

  it("does not silently reuse a credentials file missing the token", () => {
    mkdirSync(join(home, ".config", "second-brain"), { recursive: true });
    writeFileSync(sharedConfig, JSON.stringify({ workerUrl: "https://w.example" }));
    expect(run([]).status).toBe(2);
  });

  it("exits 2 instead of prompting when there is no TTY and no credentials", () => {
    const result = run([]);
    expect(result.status).toBe(2);
    expect(existsSync(devinConfig)).toBe(false);
  });

  it("--uninstall removes only our entries", () => {
    mkdirSync(join(home, ".config", "devin"), { recursive: true });
    writeFileSync(devinConfig, JSON.stringify({ hooks: { Stop: [{ matcher: "", hooks: [{ type: "command", command: "echo keep-stop" }] }] } }));
    expect(run(["https://w.example", "tok"]).status).toBe(0);
    expect(run(["--uninstall"]).status).toBe(0);
    const config = read();
    expect(config.hooks.SessionStart).toBeUndefined();
    expect(config.hooks.UserPromptSubmit).toBeUndefined();
    expect(config.hooks.SessionEnd).toBeUndefined();
    expect(config.hooks.Stop[0].hooks[0].command).toBe("echo keep-stop");
  });

  it("--uninstall removes the plaintext prompt store", () => {
    expect(run(["https://w.example", "tok"]).status).toBe(0);
    const storeDir = join(home, ".cache", "second-brain", "devin-prompts", "session-x");
    mkdirSync(storeDir, { recursive: true });
    writeFileSync(join(storeDir, "1-0-p1.json"), JSON.stringify({ text: "plaintext user turn" }));
    const result = run(["--uninstall"]);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(home, ".cache", "second-brain", "devin-prompts"))).toBe(false);
  });

  it("backs up the previous file before writing", () => {
    mkdirSync(join(home, ".config", "devin"), { recursive: true });
    writeFileSync(devinConfig, JSON.stringify({ hooks: {} }));
    expect(run(["https://w.example", "tok"]).status).toBe(0);
    expect(readdirSync(join(home, ".config", "devin")).filter(name => name.startsWith("config.json.bak-")).length).toBeGreaterThanOrEqual(1);
  });

  it("honours XDG_CONFIG_HOME for the Devin config path", () => {
    const xdg = join(home, "xdg-custom");
    const result = run(["https://w.example", "tok"], { XDG_CONFIG_HOME: xdg });
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(xdg, "devin", "config.json"))).toBe(true);
    expect(existsSync(devinConfig)).toBe(false);
  });
});

describe.skipIf(!hasPowerShell)("integrations/devin-hooks/install.ps1", () => {
  let home: string;
  let appData: string;
  let devinConfig: string;
  let sharedConfig: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sb-devin-install-win-"));
    appData = join(home, "AppData", "Roaming");
    devinConfig = join(appData, "devin", "config.json");
    sharedConfig = join(home, ".config", "second-brain", "config.json");
  });

  const run = (args: string[]) =>
    spawnSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(HOOKS, "install.ps1"), ...args], {
      env: {
        PATH: process.env.PATH!,
        USERPROFILE: home,
        APPDATA: appData,
        SystemRoot: process.env.SystemRoot,
        PATHEXT: process.env.PATHEXT,
      } as unknown as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"], encoding: "utf8",
    });
  const read = () => JSON.parse(readFileSync(devinConfig, "utf8"));

  it("installs, is idempotent, writes no token into Devin config, and uninstalls fully from a fresh config", () => {
    let result = run(["-WorkerUrl", "https://w.example/", "-Token", "tok"]);
    expect(result.status, result.stderr + result.stdout).toBe(0);
    result = run(["-WorkerUrl", "https://w.example/", "-Token", "tok"]);
    expect(result.status, result.stderr + result.stdout).toBe(0);
    const config = read();
    expectShape(config);
    expect(readFileSync(devinConfig, "utf8")).not.toContain("tok");
    expect(JSON.parse(readFileSync(sharedConfig, "utf8"))).toEqual({ workerUrl: "https://w.example", authToken: "tok" });

    result = run(["-Uninstall"]);
    expect(result.status, result.stderr + result.stdout).toBe(0);
    const removed = read();
    expect(removed.hooks ?? {}).toEqual({});
  });

  it("preserves user hooks mixed into one matcher object and removes only ours on uninstall", () => {
    mkdirSync(join(appData, "devin"), { recursive: true });
    writeFileSync(devinConfig, JSON.stringify(mixedExistingConfig()));
    const result = run(["-WorkerUrl", "https://w.example/", "-Token", "tok"]);
    expect(result.status, result.stderr + result.stdout).toBe(0);
    const config = read();
    expect(config.read_config_from).toEqual({ claude: false });
    expect(config.hooks.PostToolUse[0].hooks[0].command).toBe("echo keep-post");
    expect(config.hooks.Stop[0].hooks[0].command).toBe("echo keep-stop");
    const commands = config.hooks.SessionStart.flatMap((entry: any) => entry.hooks.map((hook: any) => hook.command));
    expect(commands.filter((command: string) => command === "echo user-hook")).toHaveLength(1);
    expect(commands.filter((command: string) => command.includes("/devin-hooks/session-start.js"))).toHaveLength(1);

    const uninstall = run(["-Uninstall"]);
    expect(uninstall.status, uninstall.stderr + uninstall.stdout).toBe(0);
    const removed = read();
    expect(removed.hooks.UserPromptSubmit).toBeUndefined();
    expect(removed.hooks.SessionEnd).toBeUndefined();
    const remaining = removed.hooks.SessionStart.flatMap((entry: any) => entry.hooks.map((hook: any) => hook.command));
    expect(remaining).toEqual(["echo user-hook"]);
    expect(removed.hooks.Stop[0].hooks[0].command).toBe("echo keep-stop");
  });

  it("refuses JSONC without rewriting it", () => {
    mkdirSync(join(appData, "devin"), { recursive: true });
    const broken = '{\n  // Devin accepts this comment.\n  "hooks": {},\n}\n';
    writeFileSync(devinConfig, broken);
    const result = run(["-WorkerUrl", "https://w.example", "-Token", "tok"]);
    expect(result.status).toBe(1);
    expect(result.stderr + result.stdout).toContain("not valid strict JSON");
    expect(readFileSync(devinConfig, "utf8")).toBe(broken);
  });

  it("does not silently reuse a malformed credentials file", () => {
    mkdirSync(join(home, ".config", "second-brain"), { recursive: true });
    writeFileSync(sharedConfig, "{ not json");
    // No parameters, no console: failing closed beats reporting success on
    // hooks that would never have credentials.
    expect(run([]).status).toBe(2);
    // Explicit parameters replace the malformed file.
    const result = run(["-WorkerUrl", "https://w.example", "-Token", "tok"]);
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(JSON.parse(readFileSync(sharedConfig, "utf8"))).toEqual({ workerUrl: "https://w.example", authToken: "tok" });
  });

  it("uninstall removes the plaintext prompt store", () => {
    expect(run(["-WorkerUrl", "https://w.example", "-Token", "tok"]).status).toBe(0);
    const storeDir = join(home, ".cache", "second-brain", "devin-prompts", "session-x");
    mkdirSync(storeDir, { recursive: true });
    writeFileSync(join(storeDir, "1-0-p1.json"), JSON.stringify({ text: "plaintext user turn" }));
    const result = run(["-Uninstall"]);
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(existsSync(join(home, ".cache", "second-brain", "devin-prompts"))).toBe(false);
  });
});
