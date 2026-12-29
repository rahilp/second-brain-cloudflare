import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");

/** Loads the board with one entry and a stubbed fetch; `reply` answers POST /loops/move. */
function load(entry: Record<string, unknown>, reply: { status: number; body: unknown }, teamMode = false) {
  const calls: { url: string; body?: any }[] = [];
  const toasts: string[] = [];
  const undos: string[] = [];
  const cards: any[] = [];
  const makeEl = (tag = "div"): any => {
    const el: any = {
      tag, hidden: false, value: "", innerHTML: "", textContent: "", className: "", style: {}, dataset: {},
      classList: { add() {}, remove() {}, toggle() {} },
      setAttribute() {}, addEventListener() {}, appendChild() {},
      querySelector: () => makeEl(),
    };
    if (tag === "article") cards.push(el);
    return el;
  };
  const els = new Map<string, any>();
  const ctx: any = {
    console, URLSearchParams,
    WORKER_URL: "https://example.test", AUTH_TOKEN: "t", TEAM_MODE: teamMode,
    localStorage: { getItem: () => null, setItem() {} },
    showToast: (m: string) => toasts.push(m),
    undoToast: (_m: string, id: string) => undos.push(id),
    fetch: async (url: string, init?: any) => {
      calls.push({ url, body: init?.body ? JSON.parse(init.body) : undefined });
      if (url.includes("/loops/move")) return { ok: reply.status < 400, status: reply.status, json: async () => reply.body };
      return { ok: true, status: 200, json: async () => [{ ...entry, content: "Fresh from the server" }] };
    },
    document: {
      getElementById: (id: string) => { if (!els.has(id)) els.set(id, makeEl()); return els.get(id); },
      createElement: makeEl, querySelectorAll: () => [], addEventListener() {},
    },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const rel of ["public/js/i18n.js", "public/utils.js", "public/js/kanban.js"]) {
    vm.runInContext(readFileSync(resolve(ROOT, rel), "utf8"), ctx);
  }
  vm.runInContext(`kanbanEntries = [${JSON.stringify(entry)}]; kanbanLoaded = true`, ctx);
  return { ctx, calls, toasts, undos, cards, entry: () => vm.runInContext("kanbanEntries[0]", ctx) };
}

const task = { id: "a", content: "Loaded a while ago", tags: ["task"], created_at: 1 };

describe("moving a Kanban card", () => {
  it("sends only the id and stage, never content or tags", async () => {
    const b = load(task, { status: 200, body: { ok: true, id: "a", tags: ["task", "added", "task:in-review"], changed: true } });
    await b.ctx.moveKanbanCard("a", "review");
    expect(b.calls).toEqual([{ url: "https://example.test/loops/move", body: { id: "a", stage: "in-review" } }]);
    expect([...b.entry().tags]).toEqual(["task", "added", "task:in-review"]);
    expect(b.undos).toEqual(["a"]);
  });

  it("offers no undo when the Worker had nothing to change", async () => {
    const b = load(task, { status: 200, body: { ok: true, id: "a", tags: ["task", "task:done"], changed: false } });
    await b.ctx.moveKanbanCard("a", "done");
    expect(b.undos).toEqual([]);
  });

  it("reports a refused move and reloads what is stored", async () => {
    const b = load(task, { status: 409, body: { ok: false, error: "Could not move, try again" } });
    await b.ctx.moveKanbanCard("a", "done");
    await new Promise((r) => setTimeout(r, 0));
    expect(b.toasts[0]).toContain("Could not move, try again");
    expect(b.calls[1].url).toContain("/list?");
    expect(b.entry().content).toBe("Fresh from the server");
  });
});

describe("Kanban card chips", () => {
  it("shows that a task is held", () => {
    const b = load({ ...task, tags: ["task", "quarantine:burst"] }, { status: 200, body: {} });
    b.ctx.renderKanbanBoard();
    expect(b.cards[0].innerHTML).toContain("tag-chip--held");
  });

  it("shows that a task is shared, on a team brain only", () => {
    const shared = { ...task, workspace: "company", actor_name: "Sam" };
    const team = load(shared, { status: 200, body: {} }, true);
    team.ctx.renderKanbanBoard();
    expect(team.cards[0].innerHTML).toContain("tag-chip--shared");
    expect(team.cards[0].innerHTML).toContain("Sam");
    const solo = load(shared, { status: 200, body: {} });
    solo.ctx.renderKanbanBoard();
    expect(solo.cards[0].innerHTML).not.toContain("tag-chip--shared");
  });
});
