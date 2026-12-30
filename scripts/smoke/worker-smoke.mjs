#!/usr/bin/env node
// Worker smoke check: run the real deploy bundle in Cloudflare's runtime and
// use it the way an AI client would. No Cloudflare account, token or network.
//
//   node scripts/smoke/worker-smoke.mjs [--repo <dir>] [--out <report.json>]
//
// Why this exists: the unit suite replaces `agents/mcp` and the OAuth provider
// with stand-ins (vitest.setup.ts), so a dependency upgrade can pass every
// test and still break every AI connection. This check does not mock them.
// It builds exactly what `wrangler deploy` would upload, runs it in workerd
// (the runtime Cloudflare runs) with a fresh local D1 and KV, and drives it:
//
//   - the MCP tool list, then a full session of tool calls through the real
//     MCP client SDK, checked step by step;
//   - the OAuth flow Claude, ChatGPT and Cursor use: register, authorize,
//     approve, token, an MCP call with that token, refresh;
//   - the REST endpoints and the discovery documents;
//   - every cron in wrangler.jsonc;
//   - a trashed memory whose digest the nightly cron retires, then restored.
//
// Workers AI and Vectorize exist only on Cloudflare, so those two bindings are
// stand-ins (scripts/smoke/stubs). Everything else is the real thing.
//
// --repo points at another checkout to test its bundle with this script, which
// is how CI runs the same check on the pull request's base for comparison.
// The report (--out) is normalized (ids, dates, ports, timings masked) so two
// reports can be diffed with scripts/smoke/compare.mjs.
//
// Exits 1 if any check fails.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { unstable_readConfig as readConfig } from "wrangler";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i === -1 ? fallback : args[i + 1];
};
const repo = resolve(opt("--repo", join(here, "..", "..")));
const outFile = opt("--out");

const TOKEN = "smoke-token";
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const STEP_TIMEOUT_MS = 30_000;
const SOURCE_TAGS = ["smoke-trash", "my-own-tag"]; // the trash check, below

const checks = []; // { section, name, ok, detail, output }
function check(section, name, ok, detail, output) {
  checks.push({ section, name, ok: Boolean(ok), detail: ok ? undefined : detail, output });
  console.log(`${ok ? "ok  " : "FAIL"} ${section} · ${name}${ok ? "" : ` — ${detail}`}`);
}

// Masks everything that differs between two healthy runs, so a diff shows
// behaviour, not noise.
function normalize(text, origin) {
  return String(text ?? "")
    .replaceAll(origin, "<origin>")
    .replace(/ws-[0-9a-f-]{36}/g, "ws-<id>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z?/g, "<time>")
    .replace(/\b\d{2}:\d{2}(?: UTC)?\b/g, "<time>")
    .replace(/\d{4}-\d{2}-\d{2}/g, "<date>")
    .replace(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2}, \d{4}/g, "<date>")
    .replace(/\b1[6-9]\d{11}\b/g, "<ms>")
    .replace(/\b1[6-9]\d{8}\b/g, "<s>")
    .replace(/"pcv1-[^"]*"/g, '"pcv1-<etag>"')
    .replace(/("?receipt"?:\s*"?)[0-9a-f]{6,}/g, "$1<receipt>")
    .replace(/[A-Za-z0-9_-]{32,}/g, "<opaque>");
}

// ---------------------------------------------------------------------------
// Build: exactly what `wrangler deploy` would upload.
const config = readConfig({ config: join(repo, "wrangler.jsonc") }, { hideWarnings: true });
const work = mkdtempSync(join(tmpdir(), "worker-smoke-"));
const bundleDir = join(work, "bundle");
console.log(`Building ${repo} (wrangler deploy --dry-run)…`);
execFileSync("npx", ["wrangler", "deploy", "--dry-run", "--outdir", bundleDir], {
  cwd: repo,
  stdio: ["ignore", "ignore", "inherit"],
  env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "true" },
});

// ---------------------------------------------------------------------------
// Run it in workerd with a fresh D1 and KV.
const runtimeErrors = [];
const d1 = (config.d1_databases ?? []).map((d) => d.binding);
const kv = (config.kv_namespaces ?? []).map((k) => k.binding);
const wrapped = {};
if (config.ai?.binding) wrapped[config.ai.binding] = { scriptName: "smoke-ai" };
for (const v of config.vectorize ?? []) wrapped[v.binding] = { scriptName: "smoke-vectorize" };
const assetsDir = config.assets?.directory ? resolve(repo, config.assets.directory) : undefined;

const mf = new Miniflare({
  host: "127.0.0.1",
  port: 0,
  unsafeTriggerHandlers: true,
  d1Persist: join(work, "d1"),
  kvPersist: join(work, "kv"),
  handleRuntimeStdio(stdout, stderr) {
    const collect = (stream, echo) =>
      stream.on("data", (chunk) => {
        const text = chunk.toString();
        echo.write(text);
        for (const line of text.split("\n")) if (/Uncaught|Unhandled|exceeded/i.test(line)) runtimeErrors.push(line.trim());
      });
    collect(stdout, process.stdout);
    collect(stderr, process.stderr);
  },
  workers: [
    {
      name: "main",
      modules: true,
      modulesRoot: bundleDir,
      scriptPath: join(bundleDir, "index.js"),
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags,
      d1Databases: d1,
      kvNamespaces: kv,
      ratelimits: Object.fromEntries((config.ratelimits ?? []).map((r) => [r.name, { namespace_id: r.namespace_id, simple: r.simple }])),
      bindings: { ...(config.vars ?? {}), AUTH_TOKEN: TOKEN },
      wrappedBindings: wrapped,
      ...(assetsDir && existsSync(assetsDir)
        ? { assets: { directory: assetsDir, binding: config.assets.binding, routerConfig: { has_user_worker: true } } }
        : {}),
    },
    { name: "smoke-ai", modules: true, modulesRoot: join(here, "stubs"), scriptPath: join(here, "stubs", "ai.mjs") },
    {
      name: "smoke-vectorize",
      modules: true,
      modulesRoot: join(here, "stubs"),
      scriptPath: join(here, "stubs", "vectorize.mjs"),
    },
  ],
});

let exitCode = 1;
try {
  const origin = (await mf.ready).origin;
  console.log(`Worker running at ${origin}\n`);
  await runChecks(origin);
  const failed = checks.filter((c) => !c.ok);
  if (runtimeErrors.length) {
    check("runtime", "no uncaught errors in the Worker", false, runtimeErrors.slice(0, 5).join(" | "));
  } else {
    check("runtime", "no uncaught errors in the Worker", true);
  }
  const total = checks.length;
  const bad = checks.filter((c) => !c.ok).length;
  console.log(`\n${total - bad}/${total} checks passed.`);
  if (outFile) {
    writeFileSync(
      outFile,
      JSON.stringify({ repo, checks: checks.map((c) => ({ ...c, output: normalize(c.output, origin) })) }, null, 1),
    );
  }
  exitCode = bad === 0 && failed.length === 0 ? 0 : 1;
} catch (error) {
  console.error(`\nThe smoke check itself crashed: ${error?.stack ?? error}`);
} finally {
  await mf.dispose().catch(() => {});
  rmSync(work, { recursive: true, force: true });
}
process.exit(exitCode);

// ---------------------------------------------------------------------------
async function runChecks(origin) {
  await mcpSession(origin);
  await oauthFlow(origin);
  await restSurface(origin);
  const trashed = await seedTrashedDigestSource(origin);
  await crons(origin);
  await restoredSourceKeepsTags(origin, trashed);
}

function textOf(result) {
  return (result?.content ?? []).map((part) => part.text ?? JSON.stringify(part)).join("\n");
}
function firstId(text) {
  return (text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/) ?? [])[0];
}

async function mcpSession(origin) {
  const client = new Client({ name: "worker-smoke", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { requestInit: { headers: AUTH } }),
  );

  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  check(
    "mcp",
    "tools/list",
    ["remember", "recall", "update", "forget", "link"].every((n) => names.includes(n)),
    `missing core tools; got ${names.join(", ")}`,
    JSON.stringify(tools.map((t) => ({ name: t.name, inputSchema: t.inputSchema, annotations: t.annotations }))),
  );

  // Each step: the tool, its arguments, and what a healthy Worker answers.
  // `expect` is matched against the tool's text; `isError` is what the MCP
  // result must report. Ids from earlier steps are filled in through ctx.
  const ctx = {};
  async function step(name, label, argsFn, { expect, isError = false, save } = {}) {
    let result;
    let failure;
    try {
      result = await client.callTool({ name, arguments: argsFn(ctx) }, undefined, { timeout: STEP_TIMEOUT_MS });
    } catch (error) {
      failure = String(error?.message ?? error);
    }
    const text = failure ? "" : textOf(result);
    if (save && !failure) ctx[save] = firstId(text);
    let ok = !failure && Boolean(result.isError) === isError && (!expect || expect.test(text));
    let detail = failure ?? `isError=${Boolean(result?.isError)} text=${JSON.stringify(text.slice(0, 200))}`;
    if (ok && save && !ctx[save]) {
      ok = false;
      detail = `no id in ${JSON.stringify(text.slice(0, 200))}`;
    }
    check("mcp", `${name}: ${label}`, ok, detail, failure ?? text);
  }

  await step("remember", "store a note", () => ({
    content: "Smoke check: the deploy checklist lives in the operations runbook",
    tags: ["smoke", "ops"],
    project: "smoke",
  }), { expect: /^Stored/, save: "a" });
  await step("remember", "store a second note", () => ({
    content: "Smoke check: release pull requests are merged with squash commits",
    tags: ["smoke"],
    volatility: "state",
  }), { expect: /^Stored/, save: "b" });
  await step("remember", "store a dated reminder", () => ({
    content: "Smoke check reminder: renew the domain certificate before it lapses",
    tags: ["smoke", "task"],
    when: new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10),
  }), { expect: /^Stored/ });
  await step("recall", "find the first note", () => ({ query: "where is the deploy checklist?" }), {
    expect: /operations runbook/,
  });
  await step("recall", "follow links (hops)", () => ({ query: "how are release pull requests merged", hops: 1, topK: 3 }), {
    expect: /squash/,
  });
  await step("list_recent", "list recent", () => ({ n: 5 }), { expect: /Smoke check/ });
  await step("explore_memory", "explore memory (text fallback)", () => ({}), { expect: /Opened the Memory Explorer[\s\S]*Smoke check/ });
  await step("get", "read one", (c) => ({ id: c.a }), { expect: /operations runbook/ });
  await step("append", "append", (c) => ({ id: c.a, addition: "It also covers rollback steps." }), {
    expect: /Appended/,
  });
  await step("update", "replace content", (c) => ({
    id: c.b,
    content: "Smoke check: release pull requests are merged with merge commits",
  }), { expect: /Updated/ });
  await step("history", "history", (c) => ({ id: c.b }), { expect: /History/ });
  await step("link", "link two notes", (c) => ({ source_id: c.a, target_id: c.b, type: "relates_to" }), {
    expect: /Linked/,
  });
  await step("connections", "list connections", (c) => ({ id: c.a }), { expect: /merge commits/ });
  await step("unlink", "unlink", (c) => ({ source_id: c.a, target_id: c.b }), { expect: /Removed/ });
  await step("set_status", "mark trusted", (c) => ({ id: c.a, status: "canonical" }), { expect: /trusted|canonical/ });
  await step("list_projects", "list projects", () => ({}), { expect: /smoke/ });
  await step("list_teams", "list teams", () => ({}), { expect: /Teams/ });
  await step("brief", "brief", () => ({}), { expect: /Second Brain/ });
  await step("digest", "digest a project", () => ({ project: "smoke" }), { expect: /digest/i });
  await step("get_prompt_capsule", "prompt capsule", () => ({ kind: "project", project_id: "smoke" }), {
    expect: /"ok": true/,
  });
  await step("share", "share to the team", (c) => ({ id: c.a }), { expect: /shared/ });
  await step("forget", "move to trash", (c) => ({ id: c.b }), { expect: /trash/ });
  await step("undo", "restore from trash", (c) => ({ id: c.b }), { expect: /Restored/ });
  await step("get", "restored note is back", (c) => ({ id: c.b }), { expect: /merge commits/ });
  await step("get", "unknown id is reported, not thrown", () => ({ id: "not-a-real-id" }), {
    expect: /No memory found/,
  });
  await step("no_such_tool", "unknown tool is rejected", () => ({}), { isError: true });

  await client.close();
}

async function oauthFlow(origin) {
  const redirect = "https://example.com/callback";
  let response = await fetch(`${origin}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Worker smoke",
      redirect_uris: [redirect],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  const registered = await response.json().catch(() => ({}));
  check("oauth", "register a client", response.status === 201 && registered.client_id, `status ${response.status}`);
  if (!registered.client_id) return;

  const verifier = "v".repeat(64);
  const challenge = Buffer.from(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  ).toString("base64url");
  const authorizeUrl =
    `${origin}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(registered.client_id)}` +
    `&redirect_uri=${encodeURIComponent(redirect)}&code_challenge=${challenge}&code_challenge_method=S256&state=smoke`;
  response = await fetch(authorizeUrl);
  const page = await response.text();
  check("oauth", "authorize page asks for the password", response.status === 200 && /name="password"/.test(page), `status ${response.status}`);

  // Approve the way a person does: submit the page's form with the password.
  const form = new URLSearchParams();
  for (const [, name, value] of page.matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"/g)) {
    form.set(name, value.replace(/&amp;/g, "&").replace(/&quot;/g, '"'));
  }
  form.set("password", TOKEN);
  const action = (page.match(/<form[^>]*action="([^"]*)"/i) ?? [])[1];
  response = await fetch(action ? new URL(action.replace(/&amp;/g, "&"), authorizeUrl) : authorizeUrl, {
    method: "POST",
    body: form,
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
  });
  const location = response.headers.get("location") ?? "";
  const back = location.startsWith(redirect) ? new URL(location) : undefined;
  const code = back?.searchParams.get("code");
  check(
    "oauth",
    "approving redirects back with a code",
    code && back.searchParams.get("state") === "smoke",
    `status ${response.status}, location ${JSON.stringify(location.slice(0, 120))}`,
  );
  if (!code) return;

  const tokenRequest = (params) =>
    fetch(`${origin}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params),
    });
  response = await tokenRequest({
    grant_type: "authorization_code",
    code,
    client_id: registered.client_id,
    redirect_uri: redirect,
    code_verifier: verifier,
  });
  const tokens = await response.json().catch(() => ({}));
  check("oauth", "exchange the code for tokens", response.status === 200 && tokens.access_token && tokens.refresh_token, `status ${response.status}`, Object.keys(tokens).sort().join(","));
  if (!tokens.access_token) return;

  const client = new Client({ name: "worker-smoke-oauth", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
      }),
    );
    const result = await client.callTool({ name: "recall", arguments: { query: "deploy checklist" } }, undefined, {
      timeout: STEP_TIMEOUT_MS,
    });
    check("oauth", "MCP call with the OAuth token", !result.isError, textOf(result).slice(0, 200));
    await client.close();
  } catch (error) {
    check("oauth", "MCP call with the OAuth token", false, String(error?.message ?? error));
  }

  response = await tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: registered.client_id });
  const refreshed = await response.json().catch(() => ({}));
  check("oauth", "refresh the token", response.status === 200 && refreshed.access_token, `status ${response.status}`);

  response = await tokenRequest({ grant_type: "authorization_code", code: "bogus", client_id: registered.client_id });
  check("oauth", "a bad code is refused", response.status === 400, `status ${response.status}`);
}

async function restSurface(origin) {
  const call = async (label, path, init, expectStatus, expectBody) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), STEP_TIMEOUT_MS);
    try {
      const response = await fetch(`${origin}${path}`, { ...init, signal: controller.signal });
      const body = await response.text();
      check(
        "rest",
        label,
        response.status === expectStatus && (!expectBody || expectBody.test(body)),
        `status ${response.status}, body ${JSON.stringify(body.slice(0, 160))}`,
        `${response.status} ${body.slice(0, 2000)}`,
      );
    } catch (error) {
      check("rest", label, false, String(error?.message ?? error));
    } finally {
      clearTimeout(timer);
    }
  };
  const json = { ...AUTH, "content-type": "application/json" };
  const mcpHeaders = { ...json, accept: "application/json, text/event-stream" };
  const initialize = (version) =>
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: version, capabilities: {}, clientInfo: { name: "old-client", version: "1" } },
    });

  await call("dashboard page", "/", {}, 200, /<html/i);
  await call("GET /health", "/health", { headers: AUTH }, 200, /"ok": ?true/);
  await call("POST /capture", "/capture", {
    method: "POST",
    headers: json,
    body: JSON.stringify({ content: "Smoke check capture from the REST endpoint about invoices", tags: ["smoke"], source: "cli" }),
  }, 200, /"ok": ?true/);
  await call("GET /recall", "/recall?query=invoices", { headers: AUTH }, 200, /invoices/);
  await call("MCP without a token is refused", "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
  }, 401);
  await call("MCP initialize, protocol 2024-11-05", "/mcp", { method: "POST", headers: mcpHeaders, body: initialize("2024-11-05") }, 200, /serverInfo/);
  await call("MCP initialize, protocol 2025-03-26", "/mcp", { method: "POST", headers: mcpHeaders, body: initialize("2025-03-26") }, 200, /serverInfo/);
  await call("OAuth server metadata", "/.well-known/oauth-authorization-server", {}, 200, /authorization_endpoint/);
  await call("OAuth resource metadata", "/.well-known/oauth-protected-resource", {}, 200, /authorization_servers/);
  await call("OAuth resource metadata for /mcp", "/.well-known/oauth-protected-resource/mcp", {}, 200, /authorization_servers/);
}

async function crons(origin) {
  for (const cron of config.triggers?.crons ?? []) {
    const before = runtimeErrors.length;
    try {
      const response = await fetch(`${origin}/cdn-cgi/handler/scheduled?cron=${encodeURIComponent(cron)}`);
      const body = await response.text();
      const ok = response.status === 200 && runtimeErrors.length === before;
      check("cron", cron, ok, `status ${response.status} ${body.slice(0, 160)} ${runtimeErrors.slice(before).join(" | ")}`);
    } catch (error) {
      check("cron", cron, false, String(error?.message ?? error));
    }
  }
}

// A memory in the trash whose digest was flagged before `digest-retired` existed. The nightly
// cron rewrites that trash row's tags. This has to run in workerd: D1's SQLite stored them as a
// JSON array, which restore reads as no tags, while Node's SQLite stored the string restore needs.
async function seedTrashedDigestSource(origin) {
  const post = async (path, body) => {
    const response = await fetch(`${origin}${path}`, {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return response.json();
  };
  try {
    const db = await mf.getD1Database(d1[0]);
    const { id } = await post("/capture", { content: "Greenhouse irrigation runs at dawn on weekdays", tags: SOURCE_TAGS, source: "cli" });
    const digest = "smoke-legacy-digest";
    await db
      .prepare("UPDATE entries SET content = content || ?, tags = ? WHERE id = ?")
      .bind(`\n\n[Digest: ${digest}]`, JSON.stringify([...SOURCE_TAGS, "rolled-up"]), id)
      .run();
    const { workspace_id } = await db.prepare("SELECT workspace_id FROM entries WHERE id = ?").bind(id).first();
    await post("/forget", { id });
    // Added after the forget, so only the nightly clean-up can retire it.
    await db
      .prepare("INSERT INTO entries (id, content, tags, source, created_at, vector_ids, workspace_id) VALUES (?, ?, ?, 'system', ?, '[]', ?)")
      .bind(digest, "Summary of greenhouse notes", JSON.stringify(["synthesized", "smoke-trash", "status:draft", "retracted-source"]), Date.now(), workspace_id)
      .run();
    // The nightly job handles one workspace per run, the one after its cursor. Make that this one.
    await db
      .prepare("UPDATE maintenance_cursor SET workspace_id = COALESCE((SELECT MAX(workspace_id) FROM entries WHERE workspace_id < ?), '') WHERE id = 1")
      .bind(workspace_id)
      .run();
    return { id, db, post };
  } catch (error) {
    check("trash", "seed a trashed digest source", false, String(error?.message ?? error));
    return undefined;
  }
}

async function restoredSourceKeepsTags(origin, seeded) {
  if (!seeded) return;
  const { id, db, post } = seeded;
  const label = "a trashed memory keeps its tags after the nightly digest clean-up";
  try {
    // The cron finishes its work in the background. A base without the clean-up never changes the row.
    for (let i = 0; i < 20; i++) {
      const row = await db.prepare("SELECT row_json FROM entries_trash WHERE id = ?").bind(id).first();
      if (!row?.row_json.includes("rolled-up")) break;
      await new Promise((done) => setTimeout(done, 500));
    }
    const restored = await post("/restore", { id });
    const row = await db.prepare("SELECT tags FROM entries WHERE id = ?").bind(id).first();
    const tags = JSON.parse(row?.tags ?? "[]");
    check("trash", label, SOURCE_TAGS.every((tag) => tags.includes(tag)), `restore ${JSON.stringify(restored)}, tags ${JSON.stringify(tags)}`);
  } catch (error) {
    check("trash", label, false, String(error?.message ?? error));
  }
}
