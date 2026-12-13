import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  lstatSync,
  readlinkSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cleanTemp } from "../helpers/tmp";
import { privateNode, PATH_WITHOUT_TEST_NODE } from "../helpers/private-node";

afterEach(cleanTemp);

const PLUGIN = resolve(
  import.meta.dirname,
  "../../integrations/opencode-plugin",
);
const hasBash =
  process.platform !== "win32" && spawnSync("bash", ["--version"]).status === 0;

describe.skipIf(!hasBash)("integrations/opencode-plugin/install.sh", () => {
  let home: string;
  let pluginsDir: string;
  let target: string;
  let config: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sb-opencode-install-"));
    pluginsDir = join(home, ".config", "opencode", "plugins");
    target = join(pluginsDir, "second-brain");
    config = join(home, ".config", "second-brain", "config.json");
  });

  // stdin is closed so a missing-argument prompt can never hang the suite.
  const run = (args: string[], env: Record<string, string> = {}) =>
    spawnSync("bash", [join(PLUGIN, "install.sh"), ...args], {
      env: {
        PATH: process.env.PATH!,
        HOME: home,
        ...env,
      } as unknown as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });

  it("with SECOND_BRAIN_NODE, runs with that node and records it for the plugin's bridge scripts", () => {
    const node = privateNode(home);
    const opencodeDir = join(home, ".config", "opencode");
    mkdirSync(opencodeDir, { recursive: true });
    writeFileSync(join(opencodeDir, "second-brain.json"), '{ "captureIdleSeconds": 30 }\n');
    const r = run(["https://w.example", "tok"], { SECOND_BRAIN_NODE: node, PATH: PATH_WITHOUT_TEST_NODE });
    expect(r.status, r.stderr).toBe(0);
    expect(lstatSync(target).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(join(opencodeDir, "second-brain.json"), "utf8"))).toEqual({
      captureIdleSeconds: 30,
      node,
    });
  });

  it("without SECOND_BRAIN_NODE, writes no plugin settings file", () => {
    expect(run(["https://w.example", "tok"]).status).toBe(0);
    expect(existsSync(join(home, ".config", "opencode", "second-brain.json"))).toBe(false);
  });

  it("leaves a second-brain.jsonc untouched and still installs", () => {
    const node = privateNode(home);
    const opencodeDir = join(home, ".config", "opencode");
    mkdirSync(opencodeDir, { recursive: true });
    const jsonc = '{\n  // mine\n  "recall": false,\n}\n';
    writeFileSync(join(opencodeDir, "second-brain.jsonc"), jsonc);
    const r = run(["https://w.example", "tok"], { SECOND_BRAIN_NODE: node });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(opencodeDir, "second-brain.jsonc"), "utf8")).toBe(jsonc);
    expect(r.stderr).toContain("second-brain.jsonc");
    expect(existsSync(join(opencodeDir, "second-brain.json"))).toBe(false);
  });

  it("links the plugin into OpenCode's automatic plugin directory", () => {
    const r = run(["https://w.example/", "tok"]);
    expect(r.status, r.stderr).toBe(0);
    expect(lstatSync(target).isSymbolicLink()).toBe(true);
    expect(resolve(readlinkSync(target))).toBe(PLUGIN);
    expect(existsSync(join(target, "index.js"))).toBe(true);
  });

  it("writes the shared credentials file with mode 600 and no token in the plugin link", () => {
    expect(run(["https://w.example/", "tok"]).status).toBe(0);
    expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({
      workerUrl: "https://w.example",
      authToken: "tok",
    });
    expect(statSync(config).mode & 0o777).toBe(0o600);
    expect(readlinkSync(target)).not.toContain("tok");
  });

  it("is idempotent: re-running replaces only its own link", () => {
    expect(run(["https://w.example", "tok"]).status).toBe(0);
    expect(run(["https://w.example", "tok"]).status).toBe(0);
    expect(lstatSync(target).isSymbolicLink()).toBe(true);
    expect(resolve(readlinkSync(target))).toBe(PLUGIN);
  });

  it("preserves another plugin in the same directory", () => {
    const other = join(pluginsDir, "someone-else");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "index.js"), "export default { id: 'other' }\n");
    expect(run(["https://w.example", "tok"]).status).toBe(0);
    expect(existsSync(join(other, "index.js"))).toBe(true);
    expect(resolve(readlinkSync(target))).toBe(PLUGIN);
  });

  it("refuses to replace a real directory that is not ours", () => {
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "keep.txt"), "do not delete\n");
    const r = run(["https://w.example", "tok"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Refusing to replace");
    expect(existsSync(join(target, "keep.txt"))).toBe(true);
  });

  it("refuses to replace a symlink that is not ours", () => {
    const foreign = join(home, "foreign-plugin");
    mkdirSync(foreign, { recursive: true });
    writeFileSync(
      join(foreign, "package.json"),
      '{"name":"not-second-brain"}\n',
    );
    mkdirSync(pluginsDir, { recursive: true });
    symlinkSync(foreign, target);
    const r = run(["https://w.example", "tok"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Refusing to replace");
    expect(lstatSync(target).isSymbolicLink()).toBe(true);
    expect(readlinkSync(target)).toBe(foreign);
  });

  it("refuses to replace a dangling symlink", () => {
    mkdirSync(pluginsDir, { recursive: true });
    symlinkSync(join(home, "missing-checkout"), target);
    const r = run(["https://w.example", "tok"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Refusing to replace");
    expect(lstatSync(target).isSymbolicLink()).toBe(true);
    expect(readlinkSync(target)).toBe(join(home, "missing-checkout"));
  });

  it("reuses ~/.config/second-brain/config.json when called with no arguments", () => {
    mkdirSync(join(home, ".config", "second-brain"), { recursive: true });
    writeFileSync(
      config,
      JSON.stringify({ workerUrl: "https://w.example", authToken: "tok" }),
    );
    const r = run([]);
    expect(r.status, r.stderr).toBe(0);
    expect(resolve(readlinkSync(target))).toBe(PLUGIN);
  });

  it("exits 2 instead of prompting when there is no TTY and no credentials", () => {
    const r = run([]);
    expect(r.status).toBe(2);
    expect(existsSync(target)).toBe(false);
  });

  it("--uninstall removes only our link and leaves credentials and other plugins", () => {
    const other = join(pluginsDir, "someone-else");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "index.js"), "export default { id: 'other' }\n");
    expect(run(["https://w.example", "tok"]).status).toBe(0);
    const r = run(["--uninstall"]);
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(target)).toBe(false);
    expect(existsSync(join(other, "index.js"))).toBe(true);
    expect(existsSync(config)).toBe(true);
  });

  it("honours OPENCODE_CONFIG_DIR", () => {
    const custom = join(home, "custom-opencode");
    const r = run(["https://w.example", "tok"], {
      OPENCODE_CONFIG_DIR: custom,
    });
    expect(r.status, r.stderr).toBe(0);
    expect(resolve(readlinkSync(join(custom, "plugins", "second-brain")))).toBe(
      PLUGIN,
    );
  });

  it("honours XDG_CONFIG_HOME", () => {
    const xdg = join(home, "xdg");
    const r = run(["https://w.example", "tok"], { XDG_CONFIG_HOME: xdg });
    expect(r.status, r.stderr).toBe(0);
    expect(
      resolve(readlinkSync(join(xdg, "opencode", "plugins", "second-brain"))),
    ).toBe(PLUGIN);
  });

  it("never touches the real home directory", () => {
    const real = join(
      process.env.HOME!,
      ".config",
      "opencode",
      "plugins",
      "second-brain",
    );
    const before = existsSync(real) ? lstatSync(real).mtimeMs : null;
    run(["https://w.example", "tok"]);
    expect(existsSync(real) ? lstatSync(real).mtimeMs : null).toBe(before);
  });
});
