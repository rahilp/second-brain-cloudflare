"use strict";
// Locate agent-hooks-core from each layout this extension is installed in:
//
//   1. the checkout:        integrations/pi-extension/ -> ../agent-hooks-core/
//   2. a copied install:    ~/.pi/agent/extensions/second-brain/agent-hooks-core/
//   3. a custom bundle:     core.js next to this file
//
// The extension itself is ESM, but the shared core is CommonJS on purpose (see
// its own header). A child process, not the Pi process, does the requiring, so
// the Pi extension loader never sees core.js.
const fs = require("node:fs");
const path = require("node:path");

module.exports = function resolveCore() {
  const candidates = [
    path.join(__dirname, "core.js"),
    path.join(__dirname, "agent-hooks-core", "core.js"),
    path.join(__dirname, "..", "agent-hooks-core", "core.js"),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* try the next layout */
    }
  }
  throw new Error(`agent-hooks-core/core.js not found next to ${__dirname}`);
};
