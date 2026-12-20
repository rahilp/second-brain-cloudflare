import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const kanban = require("../../public/js/kanban.js") as {
  classifyKanbanColumn: (entry: { tags: unknown }) => string;
  tagsAfterKanbanMove: (tags: unknown, column: string) => string[];
  isKanbanTask: (entry: { tags: unknown }) => boolean;
  kanbanTaskCode: (content: string) => string;
  kanbanTitleParts: (content: string) => { code: string; title: string; preview: string };
  parseKanbanTags: (tags: unknown) => string[];
};

describe("Kanban column classification", () => {
  it("puts an untagged-status #task in To Do", () => {
    expect(kanban.classifyKanbanColumn({ tags: ["task", "project:sb"] })).toBe("todo");
  });

  it("reads status:open and a missing status as To Do", () => {
    expect(kanban.classifyKanbanColumn({ tags: ["task", "status:open"] })).toBe("todo");
    expect(kanban.classifyKanbanColumn({ tags: '["task"]' })).toBe("todo");
  });

  it("maps workflow tags onto the named columns", () => {
    expect(kanban.classifyKanbanColumn({ tags: ["task", "task:in-progress"] })).toBe("progress");
    expect(kanban.classifyKanbanColumn({ tags: ["task", "status:in-progress"] })).toBe("progress");
    expect(kanban.classifyKanbanColumn({ tags: ["task", "task:in-review"] })).toBe("review");
    expect(kanban.classifyKanbanColumn({ tags: ["task", "status:in-review"] })).toBe("review");
    expect(kanban.classifyKanbanColumn({ tags: ["task", "task:blocked"] })).toBe("blocked");
    expect(kanban.classifyKanbanColumn({ tags: ["task", "status:blocked"] })).toBe("blocked");
  });

  it("treats task:done as Done even when another workflow tag is still present", () => {
    expect(kanban.classifyKanbanColumn({ tags: ["task", "task:done"] })).toBe("done");
    expect(kanban.classifyKanbanColumn({ tags: ["task", "task:in-progress", "task:done"] })).toBe("done");
  });

  it("lets a task: workflow tag win over a leftover status: Kanban tag", () => {
    expect(kanban.classifyKanbanColumn({ tags: ["task", "status:in-progress", "task:blocked"] })).toBe("blocked");
  });
});

describe("Kanban task membership", () => {
  it("requires the task tag and skips deprecated rows and agent logs", () => {
    expect(kanban.isKanbanTask({ tags: ["task"] })).toBe(true);
    expect(kanban.isKanbanTask({ tags: ["project:sb"] })).toBe(false);
    expect(kanban.isKanbanTask({ tags: ["task", "status:deprecated"] })).toBe(false);
    expect(kanban.isKanbanTask({ tags: ["task", "claude-response"] })).toBe(false);
  });
});

describe("Kanban agent-log exclusion", () => {
  it.each(["claude-response", "codex-response", "devin-response", "build-log", "resume-playbook"])(
    "leaves %s off the board, like GET /loops",
    (tag) => {
      expect(kanban.isKanbanTask({ tags: ["task", tag] })).toBe(false);
    },
  );
});

describe("Kanban status-tag transitions", () => {
  const base = ["task", "project:sb", "work", "status:canonical", "kind:task"];

  it("swaps mutually exclusive workflow tags and keeps task plus every other user tag", () => {
    expect(kanban.tagsAfterKanbanMove(base, "progress")).toEqual(["task", "project:sb", "work", "task:in-progress"]);
    expect(kanban.tagsAfterKanbanMove(["task", "task:in-progress", "project:sb"], "review")).toEqual([
      "task",
      "project:sb",
      "task:in-review",
    ]);
    expect(kanban.tagsAfterKanbanMove(["task", "task:in-review", "work"], "blocked")).toEqual(["task", "work", "task:blocked"]);
    expect(kanban.tagsAfterKanbanMove(["task", "task:blocked"], "done")).toEqual(["task", "task:done"]);
  });

  it("clears workflow tags when a card returns to To Do", () => {
    expect(kanban.tagsAfterKanbanMove(["task", "task:done", "project:sb", "status:canonical"], "todo")).toEqual([
      "task",
      "project:sb",
    ]);
  });

  it("keeps the task tag even if the stored list lost it", () => {
    expect(kanban.tagsAfterKanbanMove(["project:sb"], "progress")).toEqual(["project:sb", "task", "task:in-progress"]);
  });
});

describe("Kanban card title codes", () => {
  it("reads a leading task code such as SL-024", () => {
    expect(kanban.kanbanTaskCode("SL-024 Fix the board")).toBe("SL-024");
    expect(kanban.kanbanTaskCode("sb-002 ship kanban")).toBe("SB-002");
    expect(kanban.kanbanTaskCode("No code here")).toBe("");
  });

  it("does not repeat a one-line task as its own preview", () => {
    const parts = kanban.kanbanTitleParts("SL-024 Draft the Kanban review notes");
    expect(parts.code).toBe("SL-024");
    expect(parts.title).toContain("Draft the Kanban review notes");
    expect(parts.preview).toBe("");
  });
});
