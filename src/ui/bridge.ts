/**
 * postMessage JSON-RPC bridge between the Memory Explorer view and an MCP Apps
 * host (Claude, ChatGPT and other hosts that render `text/html;profile=mcp-app`).
 *
 * Ported from the yusoofsh/secbrain fork, with one change to how the host's
 * origin is handled. A view inside the host's iframe cannot know its parent's
 * origin until the parent answers. Only ui/initialize is sent with targetOrigin
 * "*". The reply's origin becomes the only target for everything after it, and
 * the only origin whose messages are read. A reply from an opaque ("null")
 * origin is refused, because nothing could then be addressed safely.
 *
 * createHostBridge is embedded in the view with String(createHostBridge), so it
 * must stay self-contained: no imports, no references to module scope.
 */

/** The only tools the view may call. All are read-only. */
export const EXPLORER_READ_TOOLS = ["list_recent", "recall", "get", "list_projects"] as const;

export interface BridgeWindow {
  parent: { postMessage(message: unknown, targetOrigin: string): void };
  addEventListener(type: "message", listener: (event: { data: unknown; origin: string; source: unknown }) => void): void;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface BridgeOptions {
  appName: string;
  appVersion: string;
  allowedTools: readonly string[];
  /** Display modes the view can handle, declared in ui/initialize so the host may honor ui/request-display-mode. */
  displayModes?: readonly string[];
  onNotification?: (method: string, params: any) => void;
  timeoutMs?: number;
}

export function createHostBridge(win: BridgeWindow, opts: BridgeOptions) {
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: unknown }>();
  const allowed = new Set(opts.allowedTools);
  let origin: string | null = null;
  let sequence = 0;
  let initId: number | null = null;
  let modelContext = false;
  let message = false;
  let initialized = false;

  function post(message: unknown) {
    if (origin === null) throw new Error("Host origin is not known yet");
    win.parent.postMessage(message, origin);
  }

  function request(method: string, params: unknown, target: string | null = origin): Promise<any> {
    if (target === null) return Promise.reject(new Error("Host origin is not known yet"));
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = win.setTimeout(() => {
        pending.delete(id);
        reject(new Error("Request timed out"));
      }, opts.timeoutMs ?? 60000);
      pending.set(id, { resolve, reject, timer });
      win.parent.postMessage({ jsonrpc: "2.0", id, method, params }, target);
    });
  }

  win.addEventListener("message", (event) => {
    if (event.source !== win.parent) return;
    const m = event.data as any;
    if (!m || typeof m !== "object" || m.jsonrpc !== "2.0") return;
    const isReply = (typeof m.id === "number" || typeof m.id === "string") && ("result" in m || "error" in m);
    if (origin === null) {
      // Before the host is known, the one message worth reading is the reply to ui/initialize.
      if (!isReply || m.id !== initId) return;
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      win.clearTimeout(p.timer);
      if (typeof event.origin !== "string" || !event.origin || event.origin === "null") {
        p.reject(new Error("Host origin is opaque"));
        return;
      }
      origin = event.origin;
      if (m.error) p.reject(new Error("Host refused initialize"));
      else p.resolve(m.result);
      return;
    }
    if (event.origin !== origin) return;
    if (isReply) {
      const p = pending.get(m.id as number);
      if (!p) return;
      pending.delete(m.id as number);
      win.clearTimeout(p.timer);
      if (m.error) p.reject(new Error("Host request failed"));
      else p.resolve(m.result);
      return;
    }
    if (typeof m.method !== "string") return;
    if (m.method === "ui/resource-teardown") {
      for (const p of pending.values()) {
        win.clearTimeout(p.timer);
        p.reject(new Error("View closed"));
      }
      pending.clear();
      if (m.id !== undefined) post({ jsonrpc: "2.0", id: m.id, result: {} });
    }
    if (opts.onNotification) opts.onNotification(m.method, m.params);
  });

  return {
    get origin() {
      return origin;
    },
    get canUpdateModelContext() {
      return modelContext;
    },
    /** True when the host declared hostCapabilities.message, so ui/message can post to the chat. */
    get canSendMessage() {
      return message;
    },
    async initialize() {
      if (initId !== null) throw new Error("Already initialized");
      const appCapabilities = opts.displayModes && opts.displayModes.length ? { availableDisplayModes: [...opts.displayModes] } : {};
      const params = { appInfo: { name: opts.appName, version: opts.appVersion }, appCapabilities, protocolVersion: "2026-01-26" };
      const done = request("ui/initialize", params, "*");
      initId = sequence;
      const result = await done;
      const caps = result && result.hostCapabilities;
      modelContext = Boolean(caps && caps.updateModelContext);
      message = Boolean(caps && caps.message);
      post({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
      initialized = true;
      return result;
    },
    /**
     * Tells the host how tall the view's content is (ui/notifications/size-changed), so
     * it can size the inline frame. Posts only to the pinned origin and only once
     * ui/initialize has completed; returns false, and posts nothing, before that.
     */
    notifySize(width: number, height: number): boolean {
      if (!initialized || origin === null) return false;
      if (!Number.isFinite(width) || !Number.isFinite(height) || width < 0 || height < 0) return false;
      post({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { width: Math.ceil(width), height: Math.ceil(height) } });
      return true;
    },
    /** Asks the host to change the display mode (ui/request-display-mode). Resolves with the mode the host actually set. */
    async requestDisplayMode(mode: "inline" | "fullscreen" | "pip"): Promise<string> {
      if (mode !== "inline" && mode !== "fullscreen" && mode !== "pip") throw new Error("Unknown display mode");
      if (!initialized) throw new Error("Host origin is not known yet");
      const result = await request("ui/request-display-mode", { mode });
      return result && typeof result.mode === "string" ? result.mode : mode;
    },
    callTool(name: string, args: Record<string, unknown>) {
      if (!allowed.has(name)) return Promise.reject(new Error("Tool not allowed"));
      return request("tools/call", { name, arguments: args });
    },
    /**
     * Posts a visible user message to the host's chat (ui/message). Params follow the
     * ext-apps SDK schema: { role: "user", content: ContentBlock[] }. Only to the pinned
     * origin, only after initialize, and only when the host offered the capability.
     */
    sendMessage(text: string) {
      if (!initialized || origin === null) return Promise.reject(new Error("Host origin is not known yet"));
      if (!message) return Promise.reject(new Error("Host does not accept messages"));
      if (typeof text !== "string" || !text) return Promise.reject(new Error("Empty message"));
      return request("ui/message", { role: "user", content: [{ type: "text", text }] });
    },
    updateModelContext(content: { type: "text"; text: string }[]) {
      if (origin !== null && !modelContext) return Promise.reject(new Error("Host does not accept model context"));
      return request("ui/update-model-context", { content });
    },
  };
}
