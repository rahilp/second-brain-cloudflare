import { buildMcpServer } from "../../src/mcp/server";
import { makeTestEnv } from "../helpers/make-env";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect, beforeAll } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");

function readInstructions(name: string) {
  return readFileSync(resolve(ROOT, "AI_Instructions", name), "utf8");
}

function availabilitySection(text: string) {
  const start = text.indexOf("MCP availability");
  expect(start).toBeGreaterThan(-1);
  return text.slice(start);
}

const ALL_FILES = {
  CLAUDE: readInstructions("CLAUDE_INSTRUCTIONS.md"),
  CODEX: readInstructions("CODEX_INSTRUCTIONS.md"),
  CURSOR: readInstructions("CURSOR_INSTRUCTIONS.md"),
  DEVIN: readInstructions("DEVIN_INSTRUCTIONS.md"),
  CHATGPT: readInstructions("CHATGPT_INSTRUCTIONS.md"),
} as const;

const FULL_PROVIDERS = ["CLAUDE", "CODEX", "CURSOR", "DEVIN"] as const;

/** Every MCP tool a team-aware client should know about. */
let MCP_TOOLS: string[];
beforeAll(async () => {
  const server = buildMcpServer(makeTestEnv(), { waitUntil: () => {} } as unknown as ExecutionContext);
  const client = new Client({ name: "instruction-drift", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    MCP_TOOLS = (await client.listTools()).tools.map(tool => tool.name);
    expect(MCP_TOOLS.length).toBeGreaterThan(0);
  } finally {
    await client.close();
    await server.close();
  }
});

describe("AI instruction files (#223 lazy MCP contract)", () => {
  for (const label of FULL_PROVIDERS) {
    const text = ALL_FILES[label];

    describe(label, () => {
      const section = () => availabilitySection(text);

      it("documents lazy MCP tool loading", () => {
        expect(section()).toMatch(/lazy/i);
        expect(section()).toMatch(/tool list/i);
      });

      it("requires verifying with a real recall call before reporting unavailable", () => {
        expect(section()).toMatch(/actually calling recall/i);
        expect(section()).toMatch(/only report .* if a real tool call returns an error/i);
      });

      it("forbids inferring unavailable from the tool list alone", () => {
        expect(section()).toMatch(/Never conclude the tools are unavailable from the tool list alone/i);
      });

      it("does not use the old blanket unavailable rule", () => {
        expect(text).not.toMatch(
          /^If the second brain MCP tools are unavailable, tell me immediately\./m,
        );
      });
    });
  }

  it("keeps full-provider availability guidance aligned on core rules", () => {
    const coreRules = [
      /Never conclude the tools are unavailable from the tool list alone/i,
      /Verify by actually calling recall/i,
      /only report .* if a real tool call returns an error/i,
    ];
    for (const rule of coreRules) {
      for (const label of FULL_PROVIDERS) {
        expect(ALL_FILES[label]).toMatch(rule);
      }
    }
  });
});

describe("AI instruction files — team workspace coverage", () => {
  for (const label of [...FULL_PROVIDERS, "CHATGPT"] as const) {
    describe(label, () => {
      const text = ALL_FILES[label];

      it("documents the single-team default", () => {
        if (label === "CODEX") {
          expect(text).toMatch(/one shared team/i);
          expect(text).not.toMatch(/v3\.0\.0/);
          expect(text).not.toMatch(/Team Edition/);
          return;
        }
        expect(text).toMatch(/v3\.0\.0.*one shared team/i);
      });

      it("lists all MCP memory tools including list_teams", () => {
        for (const tool of MCP_TOOLS) {
          expect(text).toContain(tool);
        }
      });

      it("documents list_teams for discovering team names and ids", () => {
        expect(text).toMatch(/list_teams/i);
        expect(text).toMatch(/display name/i);
      });

      it("documents personal vs company workspace layers", () => {
        expect(text).toMatch(/personal/i);
        expect(text).toMatch(/company/i);
      });

      it("documents the team parameter and when to ask the user", () => {
        expect(text).toMatch(/`team`/);
        expect(text).toMatch(/more than one/i);
      });

      it("documents share for moving between layers", () => {
        expect(text).toMatch(/share/i);
      });
    });
  }

  for (const label of FULL_PROVIDERS) {
    it(`${label}: has a dedicated Team workspaces section`, () => {
      if (label === "CODEX") {
        expect(ALL_FILES[label]).toMatch(/Team workspaces:/);
        expect(ALL_FILES[label]).not.toMatch(/Team Edition/);
        return;
      }
      expect(ALL_FILES[label]).toMatch(/Team workspaces \(Team Edition\)/);
    });
  }

  it("keeps full-provider team guidance aligned on core rules", () => {
    const teamRules = [
      /Call \*\*list_teams\*\* before writing to company/i,
      /never the display name/i,
      /\[primary\]/i,
      /Author or admin only for un-sharing/i,
    ];
    for (const label of FULL_PROVIDERS) {
      if (label === "CODEX") {
        expect(ALL_FILES[label]).toMatch(/one shared team/i);
      } else {
        expect(ALL_FILES[label]).toMatch(/v3\.0\.0.*one shared team/i);
      }
    }
    for (const rule of teamRules) {
      for (const label of FULL_PROVIDERS) {
        expect(ALL_FILES[label]).toMatch(rule);
      }
    }
  });
});

// Track 2 D4 (T-0089.6.10, spec 14 7.5): time, as-of and retraction explained in plain words,
// plus D5.3 (cite memory ids) and the held-memory rule against asking for an unread release.
describe("AI instruction files — time, validity, and D5.3/held-memory rules", () => {
  for (const label of [...FULL_PROVIDERS, "CHATGPT"] as const) {
    describe(label, () => {
      const text = ALL_FILES[label];

      it("explains as_of, valid_from, valid_until and later-retracted results", () => {
        expect(text).toMatch(/as_of/);
        expect(text).toMatch(/valid_from/);
        expect(text).toMatch(/valid_until/);
        expect(text).toMatch(/later retracted/i);
      });

      it("tells the agent to cite the memory id it relied on", () => {
        expect(text).toMatch(/name its id/i);
      });

      // T-0089.5.3 (05-proof.md Part C): the recall receipt, distinct from a memory id -
      // it cites the search itself, not one result.
      it("tells the agent it can cite the recall receipt", () => {
        expect(text).toMatch(/receipt/i);
      });

      it("never asks the user to release a held memory they have not read", () => {
        expect(text).toMatch(/(read what it says|read it themselves)/i);
      });

      it("documents standing instructions and decisions", () => {
        expect(text).toMatch(/standing/i);
        expect(text).toMatch(/decision/i);
        expect(text).toMatch(/stop_standing/);
      });
    });
  }
});
