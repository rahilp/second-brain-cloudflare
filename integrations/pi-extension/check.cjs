#!/usr/bin/env node
"use strict";
// `install.sh --check` / `install.ps1 -Check`: prove the extension can reach the
// Worker and show what the recall injection would contain, without touching Pi
// itself and without writing a capture.
const core = require(require("./resolve-core.cjs")());
const recall = require("./session-recall.cjs");

async function main() {
  const creds = core.loadCredentials();
  if (!creds) {
    console.error(
      `No credentials: set SECOND_BRAIN_URL/SECOND_BRAIN_TOKEN or write ${core.CONFIG_PATH}`,
    );
    process.exit(1);
  }
  const health = await core.fetchWithTimeout(
    `${creds.baseUrl}/health`,
    {
      headers: { Authorization: `Bearer ${creds.token}` },
    },
    10000,
  );
  if (!health.ok) {
    console.error(
      `GET /health -> HTTP ${health.status}. Token or URL is wrong.`,
    );
    process.exit(1);
  }
  const body = await health.json();
  console.log(`Worker ${body.version} at ${creds.baseUrl}`);
  console.log(
    "Pi extension: credentials OK. Recall and capture settings come from ~/.pi/agent/second-brain.json(c) (or $PI_CODING_AGENT_DIR).",
  );
  console.log("\n- recall against this brain -");
  const text = await recall.run({
    cwd: process.cwd(),
    sessionId: `check-${Date.now()}`,
    source: "startup",
    timeoutMs: 10000,
  });
  if (text) console.log(text);
  else
    console.log(
      "(no memories matched; the extension would inject nothing for this session)",
    );
  if (process.exitCode) process.exit(process.exitCode);
}

main().catch((e) => {
  console.error(e?.message ?? e);
  process.exit(1);
});
