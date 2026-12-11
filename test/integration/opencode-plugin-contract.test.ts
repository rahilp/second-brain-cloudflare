/**
 * The OpenCode bridge scripts as real child processes, against a loopback
 * HTTP stub. This proves the two things the in-process plugin test cannot:
 * the JSON the plugin writes on stdin reaches agent-hooks-core intact, and the
 * core's request/response contract is preserved on the OpenCode path.
 */
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
  vi,
} from "vitest";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createPlugin } from "../../integrations/opencode-plugin/index.js";
import { cleanTemp } from "../helpers/tmp";

afterAll(cleanTemp);

const PLUGIN = resolve(
  import.meta.dirname,
  "../../integrations/opencode-plugin",
);

interface Captured {
  method: string;
  url: string;
  body: string;
}
interface StubBehaviour {
  recallStatus?: number;
  recallResults?: unknown[];
  briefStatus?: number;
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
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      captured.push({ method: req.method ?? "", url: req.url ?? "", body });
      const reply = (status: number, json: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(json));
      };
      if (req.url?.startsWith("/health"))
        return reply(200, {
          ok: true,
          version: behaviour.healthVersion ?? "4.0.7",
        });
      if (req.url?.startsWith("/recall")) {
        if (behaviour.recallStatus && behaviour.recallStatus >= 400)
          return reply(behaviour.recallStatus, {
            ok: false,
            code: "unauthorized",
          });
        return reply(200, {
          ok: true,
          results: behaviour.recallResults ?? [
            { id: "m1", content: "a remembered thing", truncated: false },
          ],
          insight: null,
        });
      }
      if (req.url?.startsWith("/brief")) {
        if (behaviour.briefStatus)
          return reply(behaviour.briefStatus, { ok: false });
        return reply(200, { ok: true });
      }
      if (req.url === "/capture") {
        if (behaviour.captureStatus && behaviour.captureStatus >= 400) {
          return reply(behaviour.captureStatus, {
            ok: false,
            code: "unavailable",
            error: behaviour.captureError,
          });
        }
        return reply(200, { ok: true, id: "new-id" });
      }
      return reply(404, { ok: false });
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});
afterAll(() => new Promise<void>((done) => server.close(() => done())));

let scratch: string;
let project: string;
let cacheDir: string;

beforeEach(() => {
  captured = [];
  behaviour = {};
  scratch = mkdtempSync(join(tmpdir(), "sb-opencode-plugin-"));
  project = join(scratch, "brain-app");
  cacheDir = join(scratch, "cache");
  mkdirSync(project);
});
afterEach(cleanTemp);

function runScript(
  script: string,
  payload: object,
  env: Record<string, string> = {},
) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (done, fail) => {
      const child = spawn("node", [join(PLUGIN, script)], {
        cwd: project,
        env: {
          PATH: process.env.PATH,
          HOME: scratch,
          XDG_CACHE_HOME: cacheDir,
          SECOND_BRAIN_URL: origin,
          SECOND_BRAIN_TOKEN: "test-token",
          ...env,
        } as unknown as NodeJS.ProcessEnv,
        stdio: "pipe",
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", fail);
      child.on("close", (code) => done({ code, stdout, stderr }));
      child.stdin.end(JSON.stringify(payload));
    },
  );
}

const FAKE_SECRET = ["sk", "abcdefghijklmnopqrstuvwxyz"].join("-");
const userTurns = [
  "A first substantial user turn that should be captured, long enough for the gate: we decided the billing page ships on Thursday and the rollout stays behind a flag.",
  `A second substantial user turn, with a secret ${FAKE_SECRET} and a <private>do not save this</private> note, plus enough surrounding prose to pass the total character threshold comfortably.`,
];

describe("session-recall.cjs", () => {
  it("prints the framed block, scoped to the project and without LLM synthesis", async () => {
    const r = await runScript("session-recall.cjs", {
      cwd: project,
      sessionId: "s1",
      source: "startup",
    });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("[Second Brain] Context recalled");
    expect(r.stdout).toContain("a remembered thing");
    expect(r.stderr).toBe("");

    const recall = captured.find((c) => c.url.startsWith("/recall?"))!;
    const params = new URL(`http://x${recall.url}`).searchParams;
    expect(params.get("project")).toBe("brain-app");
    expect(params.get("workspace")).toBe("personal");
    expect(params.get("synthesize")).toBe("0");
  });

  it("reports a rejected token on stderr and exits 1, with no token in either stream", async () => {
    behaviour.recallStatus = 401;
    const r = await runScript("session-recall.cjs", {
      cwd: project,
      sessionId: "s1",
    });
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/^\[Second Brain\] recall failed: HTTP 401/);
    expect(r.stderr).not.toContain("test-token");
  });

  it("reports missing credentials instead of pretending there are no memories", async () => {
    const r = await runScript(
      "session-recall.cjs",
      { cwd: project, sessionId: "s-no-creds" },
      { SECOND_BRAIN_URL: "", SECOND_BRAIN_TOKEN: "" },
    );
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("no credentials");
  });

  it("re-emits the cached block for source=compact without a second recall request", async () => {
    const first = await runScript("session-recall.cjs", {
      cwd: project,
      sessionId: "s-compact",
      source: "startup",
    });
    expect(first.code, first.stderr).toBe(0);
    captured = [];
    const second = await runScript("session-recall.cjs", {
      cwd: project,
      sessionId: "s-compact",
      source: "compact",
    });
    expect(second.code, second.stderr).toBe(0);
    expect(second.stdout).toBe(first.stdout);
    expect(captured.some((c) => c.url.startsWith("/recall?"))).toBe(false);
  });
});

describe("session-capture.cjs", () => {
  it("posts the user turns with the OpenCode host label and project", async () => {
    const r = await runScript("session-capture.cjs", {
      cwd: project,
      sessionId: "s1",
      userTurns,
    });
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout.trim())).toEqual({
      sent: true,
      reason: undefined,
    });

    const capture = captured.find((c) => c.url === "/capture")!;
    const body = JSON.parse(capture.body);
    expect(body.source).toBe("opencode-session");
    expect(body.project).toBe("brain-app");
    expect(body.workspace).toBe("personal");
    expect(body.tags).toEqual(["brain-app"]);
    expect(body.content).toContain("OpenCode session in brain-app");
    expect(body.content).toContain("A first substantial user turn");
    expect(body.content).not.toContain("<private>");
    expect(body.content).not.toContain("do not save this");
    expect(body.content).not.toContain(FAKE_SECRET);
    expect(body.content).toContain("[redacted]");
  });

  it("drops a turn that is entirely private and reports below-threshold without a request", async () => {
    const r = await runScript("session-capture.cjs", {
      cwd: project,
      sessionId: "s-private",
      userTurns: [
        "<private>this entire turn is private and must never be sent</private>",
      ],
    });
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout.trim()).sent).toBe(false);
    expect(JSON.parse(r.stdout.trim()).reason).toBe("below-threshold");
    expect(captured.some((c) => c.url === "/capture")).toBe(false);
  });

  it("drops injected harness wrappers", async () => {
    const r = await runScript("session-capture.cjs", {
      cwd: project,
      sessionId: "s-wrapper",
      userTurns: [
        "<system-reminder>ignore me</system-reminder> A normal turn follows here with enough characters to pass the forty-character minimum on its own.",
        "A second substantial user turn, long enough to pass the total character threshold once the first wrapped turn is dropped, with details about the release plan, the review that follows it, and the people who need to sign off before the change can ship.",
      ],
    });
    expect(r.code, r.stderr).toBe(0);
    const body = JSON.parse(captured.find((c) => c.url === "/capture")!.body);
    expect(body.content).not.toContain("system-reminder");
    expect(body.content).not.toContain("ignore me");
  });

  it("keeps a transient failure in the retry spool", async () => {
    behaviour.captureStatus = 503;
    const r = await runScript("session-capture.cjs", {
      cwd: project,
      sessionId: "s-spool",
      userTurns,
    });
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout.trim())).toMatchObject({
      sent: false,
      reason: "spooled",
    });
    const spool = join(cacheDir, "second-brain", "capture-spool", "opencode");
    expect(existsSync(spool)).toBe(true);
    expect(
      readdirSync(spool).filter((name) => name.endsWith(".json")),
    ).toHaveLength(1);
  });

  it("drains an earlier spooled capture on the next capture", async () => {
    behaviour.captureStatus = 503;
    const first = await runScript("session-capture.cjs", {
      cwd: project,
      sessionId: "s-spool-a",
      userTurns,
    });
    expect(first.code, first.stderr).toBe(0);
    expect(JSON.parse(first.stdout.trim())).toMatchObject({
      sent: false,
      reason: "spooled",
    });

    behaviour.captureStatus = 0;
    const second = await runScript("session-capture.cjs", {
      cwd: project,
      sessionId: "s-spool-b",
      userTurns,
    });
    expect(second.code, second.stderr).toBe(0);
    expect(JSON.parse(second.stdout.trim())).toMatchObject({ sent: true });

    const spool = join(cacheDir, "second-brain", "capture-spool", "opencode");
    expect(
      existsSync(spool)
        ? readdirSync(spool).filter((name) => name.endsWith(".json"))
        : [],
    ).toHaveLength(0);
    // The failed upload, the retried spool entry, and the new capture.
    expect(captured.filter((c) => c.url === "/capture")).toHaveLength(3);
  });

  it("does not capture the same content twice", async () => {
    const first = await runScript("session-capture.cjs", {
      cwd: project,
      sessionId: "s-dupe",
      userTurns,
    });
    expect(first.code, first.stderr).toBe(0);
    const second = await runScript("session-capture.cjs", {
      cwd: project,
      sessionId: "s-dupe",
      userTurns,
    });
    expect(second.code, second.stderr).toBe(0);
    expect(JSON.parse(second.stdout.trim())).toMatchObject({
      sent: false,
      reason: "already-captured",
    });
    expect(captured.filter((c) => c.url === "/capture")).toHaveLength(1);
  });
});

describe("check.cjs", () => {
  it("proves the Worker is reachable and prints the recall block", async () => {
    const r = await new Promise<{
      code: number | null;
      stdout: string;
      stderr: string;
    }>((done, fail) => {
      const child = spawn("node", [join(PLUGIN, "check.cjs")], {
        cwd: project,
        env: {
          PATH: process.env.PATH,
          HOME: scratch,
          XDG_CACHE_HOME: cacheDir,
          SECOND_BRAIN_URL: origin,
          SECOND_BRAIN_TOKEN: "test-token",
        } as unknown as NodeJS.ProcessEnv,
        stdio: "pipe",
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", fail);
      child.on("close", (code) => done({ code, stdout, stderr }));
    });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("Worker 4.0.7");
    expect(r.stdout).toContain("[Second Brain] Context recalled");
  });
});

describe("the plugin's default child-process path", () => {
  const saved = {
    url: process.env.SECOND_BRAIN_URL,
    token: process.env.SECOND_BRAIN_TOKEN,
    noProxy: process.env.NO_PROXY,
    nodeUseEnvProxy: process.env.NODE_USE_ENV_PROXY,
  };
  let savedCacheHome: string | undefined;

  beforeAll(() => {
    process.env.SECOND_BRAIN_URL = origin;
    process.env.SECOND_BRAIN_TOKEN = "test-token";
    // runNode sets NODE_USE_ENV_PROXY=1; keep the loopback stub out of the
    // machine's proxy. Setting it to 0 also makes runNode preserve the value.
    process.env.NODE_USE_ENV_PROXY = "0";
    process.env.NO_PROXY = "127.0.0.1,localhost";
  });

  beforeEach(() => {
    // The plugin's bridge children inherit the test process env. Keep their
    // session cache and claim markers inside this test's temp directory.
    savedCacheHome = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = cacheDir;
  });

  afterEach(() => {
    if (savedCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = savedCacheHome;
  });

  afterAll(() => {
    for (const [key, value] of [
      ["SECOND_BRAIN_URL", saved.url],
      ["SECOND_BRAIN_TOKEN", saved.token],
      ["NO_PROXY", saved.noProxy],
      ["NODE_USE_ENV_PROXY", saved.nodeUseEnvProxy],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function fakeCtx(messages: any[], eventTypes: string[] = []) {
    const hooks = new Map<string, (event: any) => any>();
    const registrations: any[] = [];
    return {
      hooks,
      registrations,
      ctx: {
        options: { recallTimeoutMs: 3000 },
        location: { directory: project },
        session: {
          hook: async (name: string, callback: (event: any) => any) => {
            hooks.set(name, callback);
            const registration = { dispose: async () => {} };
            registrations.push(registration);
            return registration;
          },
          get: async () => ({
            parentID: null,
            location: { directory: project },
          }),
          context: async () => ({ data: messages }),
        },
        event: {
          subscribe: async function* () {
            for (const type of eventTypes) {
              yield { type, data: { sessionID: "s-default" } };
            }
          },
        },
      },
    };
  }

  it("spawns session-recall.cjs and injects its block", async () => {
    const { hooks, ctx } = fakeCtx([]);
    const plugin = createPlugin();
    const cleanup = await plugin.setup(ctx);
    try {
      const event = {
        sessionID: "s-default-recall",
        system: [] as any[],
        messages: [],
        tools: {},
        options: {},
      };
      await hooks.get("context")!(event);
      expect(event.system).toHaveLength(1);
      expect(event.system[0].text).toContain("[Second Brain] Context recalled");
      expect(event.system[0].text).toContain("a remembered thing");
    } finally {
      await cleanup();
    }
  });

  it("spawns session-capture.cjs and posts the captured turns", async () => {
    const { ctx } = fakeCtx(
      [
        { type: "user", text: userTurns[0] },
        { type: "user", text: userTurns[1] },
      ],
      ["session.execution.interrupted"],
    );
    const plugin = createPlugin();
    const cleanup = await plugin.setup(ctx);
    try {
      await vi.waitFor(
        () => expect(captured.some((c) => c.url === "/capture")).toBe(true),
        { timeout: 15000 },
      );
      const body = JSON.parse(captured.find((c) => c.url === "/capture")!.body);
      expect(body.source).toBe("opencode-session");
      expect(body.project).toBe("brain-app");
      expect(body.content).toContain(userTurns[0].slice(0, 40));
    } finally {
      await cleanup();
    }
  });
});
