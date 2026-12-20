import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// Windows PowerShell 5.1 reads a script without a byte-order mark in the
// system's ANSI code page, so a single em dash or ellipsis inside a quoted
// string can turn into stray quote characters and stop the whole script from
// parsing. The desktop app runs these scripts on people's computers, so they
// stay plain ASCII.
const root = join(__dirname, "../..");

function powershellScripts(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === "node_modules" || name === "target" || name === ".git") return [];
    if (statSync(path).isDirectory()) return powershellScripts(path);
    return name.endsWith(".ps1") ? [path] : [];
  });
}

describe("PowerShell scripts", () => {
  const scripts = [...powershellScripts(join(root, "integrations")), ...powershellScripts(join(root, "scripts"))];

  it("finds the installers", () => {
    expect(scripts.length).toBeGreaterThanOrEqual(8);
  });

  it.each(scripts.map((s) => [relative(root, s), s]))("%s is ASCII-only", (_name, path) => {
    const text = readFileSync(path, "utf8");
    const offenders = text
      .split("\n")
      .flatMap((line, i) => (/[^\x00-\x7F]/.test(line) ? [`line ${i + 1}: ${line.trim().slice(0, 80)}`] : []));
    expect(offenders).toEqual([]);
  });

  // `"... $Target: ..."` is a parse error in both PowerShell 5.1 and 7: `$Target:` reads as a
  // drive- or scope-qualified variable (like `$env:PATH`) and the script will not load at all.
  // Windows CI parses every script with both shells; this catches the same slip on every platform.
  it.each(scripts.map((s) => [relative(root, s), s]))("%s has no `$name:` inside a string", (_name, path) => {
    const scopes = new Set(["env", "script", "global", "local", "private", "using", "variable", "function", "alias", "script", "this"]);
    const offenders = readFileSync(path, "utf8")
      .split("\n")
      .flatMap((line, i) =>
        [...line.matchAll(/\$([A-Za-z_]\w*):(?=[\s"'.,)]|$)/g)]
          .filter((m) => !scopes.has(m[1].toLowerCase()))
          .map((m) => `line ${i + 1}: ${m[0]}  (write \${${m[1]}}: instead)`),
      );
    expect(offenders).toEqual([]);
  });
});
