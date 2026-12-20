/**
 * The desktop app installs the `brain` CLI from npm. Our package is
 * `second-brain-cf-cli`; `second-brain-cli` on npm is an unrelated package from
 * another author, and the app shipped that name from 1.0.0 to 4.0.x. Pin every
 * place that names the package so the two can never drift apart again.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(__dirname, "../..");
const read = (rel: string) => readFileSync(resolve(ROOT, rel), "utf8");

describe("CLI npm package name", () => {
  it("the Rust installer and the setup screen install second-brain-cf-cli", () => {
    expect(read("installer/src-tauri/src/cli_config.rs")).toMatch(
      /pub const CLI_PACKAGE: &str = "second-brain-cf-cli";/,
    );
    // The setup screen no longer names the package at all: it asks the app to
    // install it, and the app installs CLI_PACKAGE (see cli_install.rs).
    expect(read("installer/src-tauri/src/cli_install.rs")).toMatch(
      /pub const CLI_PACKAGE: &str = cli_config::CLI_PACKAGE;/,
    );
    expect(read("installer/src/shared.ts")).not.toMatch(/npm i(nstall)?\b|CLI_INSTALL_COMMAND/);
  });

  it("the desktop app never asks anyone to install Node.js or type an npm command", () => {
    for (const f of ["installer/src/shared.ts", "installer/src/i18n/en.ts", "installer/src/i18n/it.ts"]) {
      expect(read(f), f).not.toMatch(/npm i(nstall)? -g/);
      expect(read(f), f).not.toMatch(/Install Node\.js|Installa Node\.js/);
    }
    // The package is installed by the app's own runtime, into the app's folder.
    const rust = read("installer/src-tauri/src/cli_install.rs");
    expect(rust).toMatch(/"--ignore-scripts"/);
    expect(rust).toMatch(/\.env_clear\(\)/);
    expect(rust).not.toMatch(/login_shell\(.*npm install/);
  });

  it("nothing installs the unrelated second-brain-cli package", () => {
    const files = [
      "installer/src-tauri/src/cli_config.rs",
      "installer/src-tauri/src/cli_install.rs",
      "installer/src/shared.ts",
      "README.md",
      ".github/workflows/second-brain-sync.yaml",
    ];
    for (const f of files) {
      expect(read(f), f).not.toMatch(/npm (i|install)( -g)? second-brain-cli\b/);
      expect(read(f), f).not.toMatch(/"second-brain-cli"/);
    }
  });
});
