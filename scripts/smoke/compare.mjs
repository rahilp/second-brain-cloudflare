#!/usr/bin/env node
// Compare two worker smoke reports (scripts/smoke/worker-smoke.mjs --out):
//
//   node scripts/smoke/compare.mjs <base.json> <head.json> [--fail-on-change]
//
// Prints a Markdown summary: checks that fail on the head, checks that
// started failing, and checks whose answers changed. A changed answer is not
// a failure — features change answers on purpose — but it is exactly what a
// dependency upgrade should not do, so it is called out for review. The
// MCP tool list is compared tool by tool, because a schema change there is
// what AI clients see (a strict client can drop the whole list over one).
//
// The smoke run on the head is the gate for failures, so this exits 0 unless
// --fail-on-change is given and an answer differs. CI passes that flag when a
// pull request changes no Worker code (a dependency update, say): then any
// change in behaviour came from the dependencies, which is the breakage this
// check exists to catch.
import { readFileSync } from "node:fs";

const [baseFile, headFile] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const failOnChange = process.argv.includes("--fail-on-change");
if (!baseFile || !headFile) {
  console.error("usage: compare.mjs <base.json> <head.json>");
  process.exit(2);
}
const load = (file) => JSON.parse(readFileSync(file, "utf8")).checks;
const key = (c) => `${c.section} · ${c.name}`;
const base = new Map(load(baseFile).map((c) => [key(c), c]));
const head = load(headFile);

const lines = ["## Worker smoke check", ""];
const failing = head.filter((c) => !c.ok);
const regressions = failing.filter((c) => base.get(key(c))?.ok);
const passed = head.length - failing.length;
lines.push(`${passed}/${head.length} checks passed on this pull request.`, "");

if (failing.length) {
  lines.push("### Failing", "");
  for (const c of failing) {
    const tag = regressions.includes(c) ? " **(passes on the base branch)**" : base.has(key(c)) ? " (also fails on the base branch)" : " (new check)";
    lines.push(`- \`${key(c)}\`${tag}: ${c.detail ?? ""}`);
  }
  lines.push("");
}

function firstDifference(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const from = Math.max(0, i - 60);
  return { before: a.slice(from, i + 140), after: b.slice(from, i + 140) };
}

const changed = [];
for (const c of head) {
  const b = base.get(key(c));
  if (!b || b.output === c.output) continue;
  if (c.section === "mcp" && c.name === "tools/list") {
    const tools = (s) => new Map(JSON.parse(s || "[]").map((t) => [t.name, JSON.stringify(t)]));
    const before = tools(b.output);
    const after = tools(c.output);
    const names = new Set([...before.keys(), ...after.keys()]);
    const notes = [];
    for (const n of [...names].sort()) {
      if (!before.has(n)) notes.push(`added \`${n}\``);
      else if (!after.has(n)) notes.push(`removed \`${n}\``);
      else if (before.get(n) !== after.get(n)) notes.push(`changed \`${n}\``);
    }
    changed.push({ c, summary: `tool list: ${notes.join(", ") || "order or metadata changed"}`, ...firstDifference(b.output, c.output) });
  } else {
    changed.push({ c, summary: "answer changed", ...firstDifference(b.output, c.output) });
  }
}

if (changed.length) {
  lines.push("### Behaviour that differs from the base branch", "");
  lines.push(
    failOnChange
      ? "This pull request changes no Worker code, so these differences come from its dependency changes. **Failing** until they are fixed or explained."
      : "Not a failure on its own: expected when a pull request changes this behaviour on purpose.",
    "",
  );
  for (const { c, summary, before, after } of changed) {
    lines.push(`<details><summary><code>${key(c)}</code>: ${summary}</summary>`, "");
    lines.push("Base:", "```", before, "```", "This pull request:", "```", after, "```", "</details>", "");
  }
} else if (!failing.length) {
  lines.push("Every answer matches the base branch.");
}

console.log(lines.join("\n"));
if (regressions.length) {
  for (const c of regressions) console.log(`::error title=Worker smoke check::${key(c)} passes on the base branch and fails here`);
}
if (changed.length && failOnChange) {
  console.log(`::error title=Worker smoke check::${changed.length} answer(s) changed in a pull request that changes no Worker code; see the job summary`);
  process.exit(1);
} else if (changed.length) {
  console.log(`::warning title=Worker smoke check::${changed.length} answer(s) differ from the base branch; see the job summary`);
}
