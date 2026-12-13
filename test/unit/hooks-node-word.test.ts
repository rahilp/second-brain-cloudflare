import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The program word of a hook command on Windows.
 *
 * Hook commands run in whatever shell the AI tool picks (Git Bash, cmd, Windows
 * PowerShell, PowerShell 7). A quoted first word is a parse error in PowerShell,
 * so the desktop app registers a launcher at a path with no spaces and every
 * installer writes a plain absolute Windows path bare. The installers carry the
 * rule as an inline copy (each one is a standalone script), so this test runs
 * every copy with `process.platform` set to win32 and checks they agree with
 * each other and with devin-hooks' merge-config.js.
 */
const ROOT = join(__dirname, "../..");
const INSTALLERS = [
  "claude-code-hooks/install.sh",
  "claude-code-hooks/install.ps1",
  "cursor-hooks/install.sh",
  "cursor-hooks/install.ps1",
  "codex-cli-hooks/install.sh",
  "codex-cli-hooks/install.ps1",
];

function loadWord(file: string, platform: string): (p: string) => string {
  const text = readFileSync(join(ROOT, "integrations", file), "utf8");
  const q = text.match(/^ {2}const q = .*$/m)?.[0];
  const word = text.match(/^ {2}const word = \(p\) => \{\n[\s\S]*?\n {2}\};$/m)?.[0];
  if (!q || !word) throw new Error(`${file}: no word() found`);
  // eslint-disable-next-line no-new-func
  return new Function("process", `${q}\n${word}\nreturn word;`)({ platform });
}

const BARE = [
  "C:/Users/jo/AppData/Local/SecondBrain/bin/sb-node.exe",
  "c:\\Users\\jo\\AppData\\Local\\SecondBrain\\bin\\sb-node.exe",
  "C:\\Users\\JOSMIT~1\\AppData\\Local\\SecondBrain\\bin\\sb-node.exe",
];
const QUOTED: Array<[string, string]> = [
  ["C:\\Users\\Jo Smith\\AppData\\Local\\SecondBrain\\bin\\sb-node.exe", '"C:/Users/Jo Smith/AppData/Local/SecondBrain/bin/sb-node.exe"'],
  ["C:\\Program Files\\nodejs\\node.exe", '"C:/Program Files/nodejs/node.exe"'],
  ["C:\\Users\\José\\bin\\sb-node.exe", '"C:/Users/José/bin/sb-node.exe"'],
  ["C:\\a&b\\node.exe", '"C:/a&b/node.exe"'],
  ["C:\\100%\\node.exe", '"C:/100%/node.exe"'],
  ["\\\\server\\share\\node.exe", '"//server/share/node.exe"'],
];

describe("the program word of a hook command", () => {
  for (const file of INSTALLERS) {
    describe(file, () => {
      it("writes a plain absolute Windows path bare, with forward slashes", () => {
        const word = loadWord(file, "win32");
        for (const path of BARE) expect(word(path)).toBe(path.replace(/\\/g, "/"));
      });

      it("keeps the quoted form for any other Windows path", () => {
        const word = loadWord(file, "win32");
        for (const [path, quoted] of QUOTED) expect(word(path)).toBe(quoted);
      });

      it("never changes macOS or Linux: the path stays quoted as it was", () => {
        for (const platform of ["darwin", "linux"]) {
          const word = loadWord(file, platform);
          expect(word("/Users/jo/Library/Application Support/runtime/bin/node")).toBe(
            '"/Users/jo/Library/Application Support/runtime/bin/node"',
          );
          expect(word("/usr/local/bin/node")).toBe('"/usr/local/bin/node"');
        }
      });
    });
  }
});

describe("devin-hooks merge-config.js nodeCommand", () => {
  const merge = createRequire(import.meta.url)(join(ROOT, "integrations/devin-hooks/merge-config.js"));

  it("agrees with the installers on Windows", () => {
    for (const path of BARE) expect(merge.nodeCommand({ SECOND_BRAIN_NODE: path }, "win32")).toBe(path.replace(/\\/g, "/"));
    for (const [path, quoted] of QUOTED) expect(merge.nodeCommand({ SECOND_BRAIN_NODE: path }, "win32")).toBe(quoted);
  });

  it("is a bare node without SECOND_BRAIN_NODE, and single-quoted on POSIX", () => {
    expect(merge.nodeCommand({}, "win32")).toBe("node");
    expect(merge.nodeCommand({}, "linux")).toBe("node");
    if (process.platform !== "win32") {
      expect(merge.nodeCommand({ SECOND_BRAIN_NODE: "/opt/my node/bin/node" }, "linux")).toBe("'/opt/my node/bin/node'");
    }
  });
});
