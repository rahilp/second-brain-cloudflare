/**
 * The Devin hooks, run as real processes with the documented stdin shapes,
 * against a loopback HTTP stub (127.0.0.1:0, no real network). This proves the
 * adapter's own envelope, local-only prompt accumulation, capture orchestration,
 * dedupe and spool behavior. It does not claim a real Devin host smoke test.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { cleanTemp } from "../helpers/tmp";

afterAll(cleanTemp);

const HOOKS = resolve(import.meta.dirname, "../../integrations/devin-hooks");

interface Captured { method: string; url: string; body: string }
interface StubBehaviour {
  recallStatus?: number;
  recallResults?: unknown[];
  recallDelayMs?: number;
  captureStatus?: number;
  captureError?: string;
  healthVersion?: string;
}

let server: Server;
let origin = "";
let captured: Captured[] = [];
let behaviour: StubBehaviour = {};

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => {
      captured.push({ method: req.method ?? "", url: req.url ?? "", body });
      const reply = (status: number, json: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(json));
      };
      const send = () => {
        if (req.url?.startsWith("/health")) return reply(200, { ok: true, version: behaviour.healthVersion ?? "3.0.0" });
        if (req.url?.startsWith("/recall")) {
          if (behaviour.recallStatus && behaviour.recallStatus >= 400) return reply(behaviour.recallStatus, { ok: false, code: "unauthorized" });
          return reply(200, { ok: true, results: behaviour.recallResults ?? [{ id: "m1", content: "a remembered thing", truncated: false }], insight: null });
        }
        if (req.url?.startsWith("/brief")) return reply(200, { ok: true });
        if (req.url === "/capture") {
          if (behaviour.captureStatus && behaviour.captureStatus >= 400) return reply(behaviour.captureStatus, { ok: false, code: "unauthorized", error: behaviour.captureError });
          return reply(200, { ok: true, id: "new-id" });
        }
        return reply(404, { ok: false });
      };
      const delay = req.url?.startsWith("/recall") ? behaviour.recallDelayMs : undefined;
      delay ? setTimeout(send, delay) : send();
    });
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  origin = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});
afterAll(() => new Promise<void>(r => server.close(() => r())));

let scratch: string;
let project: string;
let cacheDir: string;

beforeEach(() => {
  captured = [];
  behaviour = {};
  scratch = mkdtempSync(join(tmpdir(), "sb-devin-hooks-"));
  project = join(scratch, "brain-app");
  cacheDir = join(scratch, "cache");
  mkdirSync(project);
});
afterEach(cleanTemp);

/** Spawn a hook as Devin would: JSON on stdin, EOF, and DEVIN_PROJECT_DIR in env. */
function runHook(script: string, payload: object, extraEnv: Record<string, string> = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((done, fail) => {
    const hooksHome = join(scratch, "hooks-home");
    mkdirSync(hooksHome, { recursive: true });
    const child = spawn("node", [`${HOOKS}/${script}`], {
      cwd: hooksHome,
      env: {
        PATH: process.env.PATH,
        HOME: scratch,
        XDG_CACHE_HOME: cacheDir,
        DEVIN_PROJECT_DIR: project,
        SECOND_BRAIN_URL: origin,
        SECOND_BRAIN_TOKEN: "test-token",
        ...extraEnv,
      } as unknown as NodeJS.ProcessEnv,
      stdio: "pipe",
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", c => { stdout += c; });
    child.stderr.on("data", c => { stderr += c; });
    child.on("error", fail);
    child.on("close", code => done({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}

const startPayload = (id = "s-1") => ({ session_id: id, hook_event_name: "SessionStart", source: "startup" });
const promptPayload = (id: string, promptId: string, prompt: string) => ({
  session_id: id,
  prompt_id: promptId,
  hook_event_name: "UserPromptSubmit",
  prompt,
});
const endPayload = (id: string) => ({ session_id: id, prompt_id: `last-${id}`, hook_event_name: "SessionEnd", reason: "complete" });
const longPrompt = (text: string) => `${text} — ${"implementation detail ".repeat(5)}`;
const runPrompt = (id: string, promptId: string, prompt: string, env: Record<string, string> = {}) =>
  runHook("user-prompt.js", promptPayload(id, promptId, prompt), env);
const runEnd = (id: string, env: Record<string, string> = {}) => runHook("session-end.js", endPayload(id), env);
const seedPrompts = async (id: string, env: Record<string, string> = {}) => {
  for (let i = 1; i <= 3; i++) {
    const result = await runPrompt(id, `p-${id}-${i}`, longPrompt(`turn ${i}: please remember this decision`), env);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
  }
};
const spooled = () => {
  const dir = join(cacheDir, "second-brain", "capture-spool", "devin");
  return existsSync(dir) ? readdirSync(dir).filter(name => name.endsWith(".json")) : [];
};

describe("session-start.js", () => {
  it("emits Devin's nested hookSpecificOutput.additionalContext shape", async () => {
    const result = await runHook("session-start.js", startPayload());
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    const lines = result.stdout.trim().split("\n");
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]);
    expect(Object.keys(parsed)).toEqual(["hookSpecificOutput"]);
    expect(parsed.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(parsed.hookSpecificOutput.additionalContext).toContain("[Second Brain] Context recalled");
    expect(parsed.hookSpecificOutput.additionalContext).toContain("a remembered thing");
    expect(parsed.hookSpecificOutput.additionalContext).not.toContain("test-token");
    expect(parsed.hookSpecificOutput.additionalContext).not.toContain("Bearer");
  });

  it("scopes recall to DEVIN_PROJECT_DIR, not the directory the hook runs from", async () => {
    await runHook("session-start.js", startPayload());
    const recall = captured.find(c => c.url.startsWith("/recall?"))!;
    expect(new URL(`http://x${recall.url}`).searchParams.get("project")).toBe("brain-app");
  });

  it("does not inject again for source resume", async () => {
    const result = await runHook("session-start.js", { ...startPayload(), source: "resume" });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("");
    expect(captured.filter(c => c.url.startsWith("/recall?"))).toHaveLength(0);
  });

  it("reports a rejected token without exposing it", async () => {
    behaviour.recallStatus = 401;
    const result = await runHook("session-start.js", startPayload());
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/^\[Second Brain\] recall failed: HTTP 401/);
    expect(result.stderr).not.toContain("test-token");
    expect(result.stderr).not.toContain("Bearer");
  });

  it("stays within the 3s cap even when recall is slow", async () => {
    behaviour.recallDelayMs = 6000;
    const started = Date.now();
    const result = await runHook("session-start.js", startPayload());
    // The failure line reports the step's share of the deadline — always a
    // little under the nominal 3 s cap because startup time is already spent,
    // never the 6 s the server would have taken. The elapsed bound is the real
    // proof, with room for node startup and shutdown on a loaded machine.
    expect(result.stderr).toMatch(/^\[Second Brain\] recall failed: no reply within [123]\.\ds/);
    expect(Date.now() - started).toBeLessThan(4500);
    expect(result.code).toBe(1);
  }, 10000);

  it("does nothing without credentials and honours the recall opt-out", async () => {
    const noCreds = await runHook("session-start.js", startPayload(), { SECOND_BRAIN_URL: "", SECOND_BRAIN_TOKEN: "" });
    expect(noCreds.code).toBe(0);
    expect(noCreds.stdout).toBe("");
    expect(captured).toHaveLength(0);
    const optedOut = await runHook("session-start.js", startPayload(), { SECOND_BRAIN_HOOK_RECALL: "0" });
    expect(optedOut.stdout).toBe("");
    expect(captured).toHaveLength(0);
  });
});

describe("UserPromptSubmit then SessionEnd", () => {
  it("UserPromptSubmit makes no network request and prints nothing", async () => {
    await runPrompt("s-1", "p1", longPrompt("a first decision"));
    expect(captured).toHaveLength(0);
  });

  it("captures one sanitized session excerpt at SessionEnd", async () => {
    await seedPrompts("s-1");
    const result = await runEnd("s-1");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("");
    const captures = captured.filter(c => c.url === "/capture");
    expect(captures).toHaveLength(1);
    const body = JSON.parse(captures[0].body);
    expect(body.source).toBe("devin-session");
    expect(body.workspace).toBe("personal");
    expect(body.content).toMatch(/^Devin session in brain-app, \d{4}-\d{2}-\d{2}/);
    expect(body.content).toContain("User: turn 1: please remember this decision");
    expect(body.content).toContain("User: turn 3: please remember this decision");
    expect(body.content.length).toBeLessThanOrEqual(2000);
    expect(body.tags).toEqual(["brain-app"]);
  });

  it("secrets are redacted before they ever reach the capture request", async () => {
    await runPrompt("s-secret", "p1", longPrompt("use test-token and sk-abcdef1234567890ABCDEF in this example"));
    await runPrompt("s-secret", "p2", longPrompt("a second substantial user decision for context"));
    await runPrompt("s-secret", "p3", longPrompt("a third substantial user decision for context"));
    const result = await runEnd("s-secret");
    expect(result.code, result.stderr).toBe(0);
    const body = JSON.parse(captured.find(c => c.url === "/capture")!.body);
    expect(body.content).not.toContain("test-token");
    expect(body.content).not.toContain("sk-abcdef1234567890ABCDEF");
    expect(body.content).toContain("[redacted]");
  });

  it("a duplicated prompt_id is stored once", async () => {
    await runPrompt("s-dupe", "p1", longPrompt("first real turn"));
    await runPrompt("s-dupe", "p1", longPrompt("duplicate delivery of first real turn"));
    await runPrompt("s-dupe", "p2", longPrompt("second real turn"));
    await runPrompt("s-dupe", "p3", longPrompt("third real turn"));
    await runEnd("s-dupe");
    const body = JSON.parse(captured.find(c => c.url === "/capture")!.body);
    expect(body.content).toContain("first real turn");
    expect(body.content).not.toContain("duplicate delivery");
  });

  it("never captures the same session twice", async () => {
    await seedPrompts("s-2");
    await runEnd("s-2");
    captured = [];
    const second = await runEnd("s-2");
    expect(second.code, second.stderr).toBe(0);
    expect(captured.filter(c => c.url === "/capture")).toHaveLength(0);
  });

  it("SessionEnd with no stored prompts is a quiet no-op", async () => {
    const result = await runEnd("s-empty");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("");
    expect(captured).toHaveLength(0);
  });

  it("reports a rejected token on capture without leaking it", async () => {
    behaviour.captureStatus = 401;
    await seedPrompts("s-401");
    const result = await runEnd("s-401");
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^\[Second Brain\] session capture failed: HTTP 401/);
    expect(result.stderr).not.toContain("test-token");
    expect(result.stderr).not.toContain("Bearer");
  });

  it("does not capture against a Worker older than 3.0, and says so once", async () => {
    behaviour.healthVersion = "2.4.0";
    await seedPrompts("s-old-1");
    const first = await runEnd("s-old-1");
    expect(first.code).toBe(1);
    expect(first.stderr).toContain("needs Worker 3.0+");
    await seedPrompts("s-old-2");
    const second = await runEnd("s-old-2");
    expect(second.code).toBe(0);
    expect(captured.filter(c => c.url === "/capture")).toHaveLength(0);
  });

  it("keeps the capture when the Worker is down, and a later SessionStart resends it after recall", async () => {
    await seedPrompts("s-down");
    behaviour.captureStatus = 503; // the same brain, briefly down: the retry must go back to it
    const endResult = await runEnd("s-down");
    behaviour.captureStatus = undefined;
    captured = [];
    expect(endResult.code).toBe(0);
    expect(endResult.stderr).toContain("Capture kept on this computer to retry.");
    expect(spooled()).toHaveLength(1);

    const start = await runHook("session-start.js", startPayload("s-next"));
    expect(start.code, start.stderr).toBe(0);
    const order = captured.map(c => c.url.split("?")[0]);
    expect(order.lastIndexOf("/recall")).toBeLessThan(order.indexOf("/capture"));
    expect(spooled()).toHaveLength(0);
  });

  it("honours the Devin capture opt-out without affecting recall", async () => {
    await seedPrompts("s-optout", { SECOND_BRAIN_HOOK_CAPTURE_DEVIN: "0" });
    const endResult = await runEnd("s-optout", { SECOND_BRAIN_HOOK_CAPTURE_DEVIN: "0" });
    expect(endResult.code, endResult.stderr).toBe(0);
    expect(captured.filter(c => c.url === "/capture")).toHaveLength(0);
    const start = await runHook("session-start.js", startPayload("s-optout-start"), { SECOND_BRAIN_HOOK_CAPTURE_DEVIN: "0" });
    expect(start.code, start.stderr).toBe(0);
    expect(start.stdout).toContain("hookSpecificOutput");
  });

  it("dry run prints the capture body and sends nothing", async () => {
    await seedPrompts("s-dry");
    const result = await runEnd("s-dry", { SECOND_BRAIN_DRY_RUN: "1" });
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ source: "devin-session", project: "brain-app" });
    expect(captured.filter(c => c.url === "/capture")).toHaveLength(0);
  });
});
