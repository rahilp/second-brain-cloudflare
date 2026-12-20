/**
 * The Memory Explorer's postMessage bridge to an MCP Apps host.
 *
 * Before the host's first reply the view cannot know the host's origin, so the
 * only message it may send with targetOrigin "*" is ui/initialize. Everything
 * else waits for the origin the reply came from, and a reply from an opaque
 * ("null") origin is refused. Tool calls are limited to the read tools.
 */
import vm from "node:vm";
import { describe, it, expect } from "vitest";
import { createHostBridge, EXPLORER_READ_TOOLS } from "../../src/ui/bridge";
import { memoryExplorerHtml } from "../../src/ui/memory-explorer";

type Posted = { message: any; target: string };

function fakeWindow() {
  const posted: Posted[] = [];
  const listeners: ((e: any) => void)[] = [];
  const parent = { postMessage: (message: any, target: string) => posted.push({ message, target }) };
  const win = {
    parent,
    addEventListener: (type: string, fn: (e: any) => void) => { if (type === "message") listeners.push(fn); },
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (t: any) => clearTimeout(t),
  };
  const deliver = (data: any, origin: string, source: unknown = parent) => listeners.forEach((fn) => fn({ data, origin, source }));
  return { win, posted, deliver, parent };
}

const HOST = "https://host.example";

async function initialized(capabilities: Record<string, unknown> = { updateModelContext: {} }) {
  const f = fakeWindow();
  const bridge = createHostBridge(f.win as any, { appName: "t", appVersion: "1", allowedTools: [...EXPLORER_READ_TOOLS] });
  const init = bridge.initialize();
  const req = f.posted[0].message;
  f.deliver({ jsonrpc: "2.0", id: req.id, result: { hostCapabilities: capabilities, hostContext: {} } }, HOST);
  await init;
  return { ...f, bridge };
}

describe("host bridge origin handling", () => {
  it("sends only ui/initialize to '*' before the host replies", async () => {
    const f = fakeWindow();
    const bridge = createHostBridge(f.win as any, { appName: "t", appVersion: "1", allowedTools: ["list_recent"] });
    void bridge.initialize().catch(() => {});
    expect(f.posted).toHaveLength(1);
    expect(f.posted[0]).toMatchObject({ target: "*", message: { method: "ui/initialize" } });
    await expect(bridge.callTool("list_recent", {})).rejects.toThrow();
    await expect(bridge.updateModelContext([{ type: "text", text: "x" }])).rejects.toThrow();
    expect(f.posted).toHaveLength(1);
  });

  it("learns the origin from the reply and pins every later message to it", async () => {
    const { posted, bridge } = await initialized();
    expect(bridge.origin).toBe(HOST);
    expect(posted[1]).toMatchObject({ target: HOST, message: { method: "ui/notifications/initialized" } });
    void bridge.callTool("list_recent", { n: 10 }).catch(() => {});
    expect(posted[2]).toMatchObject({ target: HOST, message: { method: "tools/call", params: { name: "list_recent" } } });
    expect(posted.every((p, i) => i === 0 || p.target === HOST)).toBe(true);
  });

  it("ignores messages from anything but the parent window, and from other origins once known", async () => {
    const { posted, bridge, deliver } = await initialized();
    const call = bridge.callTool("recall", { query: "q" });
    const id = posted.at(-1)!.message.id;
    deliver({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "spoof" }] } }, "https://evil.example");
    deliver({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "spoof" }] } }, HOST, {});
    deliver({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "real" }] } }, HOST);
    await expect(call).resolves.toMatchObject({ content: [{ text: "real" }] });
  });

  it("refuses an initialize reply from an opaque origin", async () => {
    const f = fakeWindow();
    const bridge = createHostBridge(f.win as any, { appName: "t", appVersion: "1", allowedTools: ["list_recent"] });
    const init = bridge.initialize();
    f.deliver({ jsonrpc: "2.0", id: f.posted[0].message.id, result: {} }, "null");
    await expect(init).rejects.toThrow();
    expect(bridge.origin).toBeNull();
  });

  it("does not accept notifications before the origin is known", async () => {
    const f = fakeWindow();
    const seen: string[] = [];
    const bridge = createHostBridge(f.win as any, { appName: "t", appVersion: "1", allowedTools: [], onNotification: (m) => seen.push(m) });
    void bridge.initialize().catch(() => {});
    f.deliver({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: {} }, HOST);
    expect(seen).toEqual([]);
  });

  it("answers a teardown request at the known origin", async () => {
    const { posted, deliver } = await initialized();
    deliver({ jsonrpc: "2.0", id: 99, method: "ui/resource-teardown", params: {} }, HOST);
    expect(posted.at(-1)).toEqual({ target: HOST, message: { jsonrpc: "2.0", id: 99, result: {} } });
  });
});

describe("host bridge size and display mode", () => {
  it("posts ui/notifications/size-changed only to the pinned origin, and only after initialize", async () => {
    const f = fakeWindow();
    const bridge = createHostBridge(f.win as any, { appName: "t", appVersion: "1", allowedTools: [] });
    expect(bridge.notifySize(400, 300)).toBe(false);
    const init = bridge.initialize();
    expect(bridge.notifySize(400, 300)).toBe(false); // sent ui/initialize, host has not answered
    f.deliver({ jsonrpc: "2.0", id: f.posted[0].message.id, result: { hostCapabilities: {}, hostContext: {} } }, HOST);
    expect(bridge.notifySize(400, 300)).toBe(false); // origin known, initialized not yet sent
    await init;
    expect(f.posted).toHaveLength(2);
    expect(bridge.notifySize(400.2, 299.4)).toBe(true);
    expect(f.posted[2]).toEqual({ target: HOST, message: { jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { width: 401, height: 300 } } });
  });

  it("refuses sizes that are not finite non-negative numbers", async () => {
    const { posted, bridge } = await initialized();
    const before = posted.length;
    for (const [w, h] of [[NaN, 10], [10, Infinity], [-1, 10], [10, -5]]) expect(bridge.notifySize(w, h)).toBe(false);
    expect(posted.length).toBe(before);
  });

  it("declares its display modes in ui/initialize only when given some", () => {
    const a = fakeWindow();
    void createHostBridge(a.win as any, { appName: "t", appVersion: "1", allowedTools: [], displayModes: ["inline", "fullscreen"] }).initialize().catch(() => {});
    expect(a.posted[0].message.params.appCapabilities).toEqual({ availableDisplayModes: ["inline", "fullscreen"] });
    const b = fakeWindow();
    void createHostBridge(b.win as any, { appName: "t", appVersion: "1", allowedTools: [] }).initialize().catch(() => {});
    expect(b.posted[0].message.params.appCapabilities).toEqual({});
  });

  it("requests a display mode at the pinned origin and resolves with the mode the host set", async () => {
    const { posted, bridge, deliver } = await initialized();
    const asked = bridge.requestDisplayMode("fullscreen");
    expect(posted.at(-1)).toMatchObject({ target: HOST, message: { method: "ui/request-display-mode", params: { mode: "fullscreen" } } });
    deliver({ jsonrpc: "2.0", id: posted.at(-1)!.message.id, result: { mode: "inline" } }, HOST);
    await expect(asked).resolves.toBe("inline");
    await expect(bridge.requestDisplayMode("sideways" as any)).rejects.toThrow();
  });

  it("does not request a display mode before initialize", async () => {
    const f = fakeWindow();
    const bridge = createHostBridge(f.win as any, { appName: "t", appVersion: "1", allowedTools: [] });
    await expect(bridge.requestDisplayMode("fullscreen")).rejects.toThrow();
    expect(f.posted).toHaveLength(0);
  });
});

describe("host bridge tool allowlist", () => {
  it("is exactly the four read tools", () => {
    expect([...EXPLORER_READ_TOOLS].sort()).toEqual(["get", "list_projects", "list_recent", "recall"]);
    // The panel never calls the tool that opens it.
    expect(EXPLORER_READ_TOOLS as readonly string[]).not.toContain("explore_memory");
  });

  it("refuses a tool outside the allowlist without posting", async () => {
    const { posted, bridge } = await initialized();
    const before = posted.length;
    for (const name of ["remember", "forget", "update", "share", "undo"]) {
      await expect(bridge.callTool(name, {})).rejects.toThrow();
    }
    expect(posted.length).toBe(before);
  });

  it("refuses model context when the host does not offer it", async () => {
    const { posted, bridge } = await initialized({});
    const before = posted.length;
    await expect(bridge.updateModelContext([{ type: "text", text: "x" }])).rejects.toThrow();
    expect(posted.length).toBe(before);
  });
});

describe("host bridge ui/message", () => {
  it("posts { role: 'user', content: [text] } to the pinned origin when the host offers message", async () => {
    const { posted, bridge, deliver } = await initialized({ message: {} });
    expect(bridge.canSendMessage).toBe(true);
    expect(bridge.canUpdateModelContext).toBe(false);
    const sent = bridge.sendMessage("hello");
    expect(posted.at(-1)).toMatchObject({ target: HOST, message: { jsonrpc: "2.0", method: "ui/message", params: { role: "user", content: [{ type: "text", text: "hello" }] } } });
    deliver({ jsonrpc: "2.0", id: posted.at(-1)!.message.id, result: {} }, HOST);
    await expect(sent).resolves.toEqual({});
  });

  it("refuses without the capability, before initialize, and for empty text, posting nothing", async () => {
    const without = await initialized({ updateModelContext: {} });
    expect(without.bridge.canSendMessage).toBe(false);
    const before = without.posted.length;
    await expect(without.bridge.sendMessage("x")).rejects.toThrow();
    expect(without.posted.length).toBe(before);

    const f = fakeWindow();
    const early = createHostBridge(f.win as any, { appName: "t", appVersion: "1", allowedTools: [] });
    await expect(early.sendMessage("x")).rejects.toThrow();
    expect(f.posted).toHaveLength(0);

    const { bridge, posted } = await initialized({ message: {} });
    const n = posted.length;
    await expect(bridge.sendMessage("")).rejects.toThrow();
    expect(posted.length).toBe(n);
  });

  it("rejects a reply to ui/message from another origin, and settles on the real one", async () => {
    const { posted, bridge, deliver } = await initialized({ message: {} });
    const sent = bridge.sendMessage("hi");
    const id = posted.at(-1)!.message.id;
    let settled = false;
    void sent.then(() => { settled = true; }, () => { settled = true; });
    deliver({ jsonrpc: "2.0", id, result: {} }, "https://evil.example");
    await Promise.resolve();
    expect(settled).toBe(false);
    deliver({ jsonrpc: "2.0", id, error: { code: -32000, message: "Message sending denied" } }, HOST);
    await expect(sent).rejects.toThrow();
  });
});

describe("explorer page script", () => {
  it("compiles and embeds the bridge with the same allowlist", () => {
    const script = /<script type="module">([\s\S]*)<\/script>/.exec(memoryExplorerHtml)?.[1];
    expect(script).toBeTruthy();
    expect(() => new vm.Script(script!)).not.toThrow();
    expect(script).toContain('["list_recent","recall","get","list_projects"]');
  });
});
