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
    expect(read("installer/src/shared.ts")).toMatch(
      /const CLI_INSTALL_COMMAND = "npm i -g second-brain-cf-cli";/,
    );
  });

  it("nothing installs the unrelated second-brain-cli package", () => {
    const files = [
      "installer/src-tauri/src/cli_config.rs",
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
