/**
 * One version is shared by the Worker (`SB_VERSION`), MCP initialize, and the
 * desktop app. The app version lives in five files that must agree with that
 * constant, and nothing but habit kept them aligned.
 *
 * They drift in ways that are quiet and expensive. tauri.conf.json is what the
 * built app reports and what the updater compares against; Cargo.toml is what
 * `cargo` stamps into the binary; installer/package.json is what npm sees;
 * package-lock.json is what `npm ci` installs from, and npm calls a lockfile
 * whose version disagrees with package.json out of sync; and Cargo.lock is
 * regenerated from Cargo.toml, so a bump that forgets `cargo update` leaves the
 * lockfile behind and the next build rewrites it as an unrelated diff.
 *
 * package-lock.json is here because it was the one this test did not cover.
 * release.mjs never wrote it, so it sat two releases stale — 1.2.3 while the app
 * shipped 1.3.1 — and nothing failed, which is exactly how it survived that long.
 *
 * scripts/release.mjs writes the first four and runs cargo update for the fifth.
 * This test is what makes that the only correct path — a hand-edited bump that
 * misses a file fails CI on the branch rather than at release time.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");
const read = (p: string) => readFileSync(resolve(ROOT, p), "utf8");

const SEMVER = /^\d+\.\d+\.\d+$/;

function tauriConfVersion(): string {
  return JSON.parse(read("installer/src-tauri/tauri.conf.json")).version;
}

function installerPkgVersion(): string {
  return JSON.parse(read("installer/package.json")).version;
}

/**
 * npm records the version twice. Both are asserted: a lockfile whose root
 * package entry disagrees with its top-level field is as out-of-sync as one that
 * disagrees with package.json, and only one of the two is obvious on inspection.
 */
function installerLockVersions(): string {
  const lock = JSON.parse(read("installer/package-lock.json"));
  const root = lock.packages?.[""]?.version;
  if (lock.version !== root) {
    throw new Error(
      `installer/package-lock.json disagrees with itself: version ${lock.version}, packages[""].version ${root}`,
    );
  }
  return lock.version;
}

function cargoTomlVersion(): string {
  const m = read("installer/src-tauri/Cargo.toml").match(/^version = "([^"]+)"/m);
  if (!m) throw new Error("no version in installer/src-tauri/Cargo.toml");
  return m[1];
}

/** The version recorded for our own crate, not one of its dependencies. */
function cargoLockVersion(): string {
  const lock = read("installer/src-tauri/Cargo.lock");
  const m = lock.match(/name = "second-brain-desktop"\nversion = "([^"]+)"/);
  if (!m) throw new Error("second-brain-desktop not found in Cargo.lock");
  return m[1];
}

function workerVersion(): string {
  const m = read("src/env.ts").match(/SB_VERSION\s*=\s*"([^"]+)"/);
  if (!m) throw new Error("no SB_VERSION in src/env.ts");
  return m[1];
}

/**
 * The version MCP clients see on initialize is the `version` passed to
 * `new McpServer(...)`. SDK 1.30 returns that object as `serverInfo`.
 * It has to be the `SB_VERSION` binding: a string literal, even one that
 * matches today, is what release bumps leave behind.
 */
function mcpInitializeVersion(): { arg: string; value: string } {
  const src = read("src/mcp/server.ts");
  const ctor = src.match(/new McpServer\(\{[^}]*\bversion:\s*([^,}\n]+)/);
  if (!ctor) throw new Error("McpServer constructor version not found in src/mcp/server.ts");
  const arg = ctor[1].trim();
  if (arg === "SB_VERSION") {
    if (!/import\s*\{[^}]*\bSB_VERSION\b[^}]*\}\s*from\s*"\.\.\/env"/.test(src)) {
      throw new Error("MCP constructor passes SB_VERSION but src/mcp/server.ts does not import it from ../env");
    }
    return { arg, value: workerVersion() };
  }
  const literal = arg.match(/^["']([^"']+)["']$/);
  if (literal) return { arg, value: literal[1] };
  throw new Error(`MCP constructor version must be the SB_VERSION binding from src/env.ts, found ${arg}`);
}

const sources: [string, () => string][] = [
  ["installer/src-tauri/tauri.conf.json", tauriConfVersion],
  ["installer/package.json", installerPkgVersion],
  ["installer/package-lock.json", installerLockVersions],
  ["installer/src-tauri/Cargo.toml", cargoTomlVersion],
  ["installer/src-tauri/Cargo.lock", cargoLockVersion],
];

describe("desktop app version is consistent", () => {
  it("every file carries the same version", () => {
    const found = sources.map(([name, get]) => [name, get()] as const);
    const distinct = [...new Set(found.map(([, v]) => v))];
    expect(
      distinct.length,
      `app version differs across files:\n${found.map(([n, v]) => `  ${v}  ${n}`).join("\n")}\n` +
        "Bump with `npm run deploy:app -- <version|patch|minor|major>`, which writes all five.",
    ).toBe(1);
  });

  for (const [name, get] of sources) {
    it(`${name} holds a plain semver`, () => {
      expect(get()).toMatch(SEMVER);
    });
  }
});

describe("MCP, Worker, and desktop app versions match", () => {
  it("SB_VERSION is a plain semver", () => {
    expect(workerVersion()).toMatch(SEMVER);
  });

  /**
   * The desktop app compares `SB_VERSION` against the deployed Worker to offer
   * a one-click update, and MCP initialize reports that same constant as
   * `serverInfo.version`. A malformed value makes the comparison meaningless,
   * and a mismatch means a client, a redeployed Worker, and the app disagree
   * about which release this is.
   */
  it("is readable by the update check that compares it", () => {
    const [major, minor, patch] = workerVersion().split(".").map(Number);
    expect(Number.isInteger(major)).toBe(true);
    expect(Number.isInteger(minor)).toBe(true);
    expect(Number.isInteger(patch)).toBe(true);
  });

  it("MCP initialize, SB_VERSION, and every app version file are the same version", () => {
    const mcp = mcpInitializeVersion();
    const found: [string, string][] = [
      ["src/env.ts SB_VERSION", workerVersion()],
      ["src/mcp/server.ts MCP initialize", mcp.value],
      ...sources.map(([name, get]) => [name, get()] as [string, string]),
    ];
    const distinct = [...new Set(found.map(([, v]) => v))];
    expect(
      distinct.length,
      `version differs across MCP initialize, the Worker, and the desktop app:\n${found
        .map(([n, v]) => `  ${v}  ${n}`)
        .join("\n")}\n` +
        "These stay together. MCP initialize must pass SB_VERSION, and the app files are written with it.",
    ).toBe(1);
    expect(
      mcp.arg,
      `MCP constructor version is ${mcp.arg}. Pass SB_VERSION so a later release bump cannot leave initialize behind.`,
    ).toBe("SB_VERSION");
  });
});

describe("release tooling stays the single path", () => {
  it("release.mjs still writes every app-version file this test checks", () => {
    const script = read("scripts/release.mjs");
    for (const f of ["tauri.conf.json", "installer/package.json", "installer/package-lock.json", "Cargo.toml"]) {
      expect(script, `release.mjs no longer writes ${f}`).toContain(f);
    }
    // Cargo.lock is derived, so the script must run cargo rather than edit it.
    expect(script).toContain("cargo update -p second-brain-desktop");
  });
});
