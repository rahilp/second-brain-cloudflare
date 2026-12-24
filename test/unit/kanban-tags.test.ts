import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { withTaskStage } from "../../src/memory/loops";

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
  const stages = { todo: "open", progress: "in-progress", review: "in-review", blocked: "blocked", done: "done" } as const;

  it.each(Object.entries(stages))("a move to %s swaps only the workflow tag, like the Worker", (column, stage) => {
    const tags = ["task", "Task:Blocked", "project:sb", "status:in-progress", "outcome:won", "confidence:high", "quarantine:burst"];
    const next = kanban.tagsAfterKanbanMove(tags, column);
    expect(next).toEqual(["task", "project:sb", "status:in-progress", "outcome:won", "confidence:high", "quarantine:burst", `task:${stage}`]);
    expect(next).toEqual(withTaskStage(tags, stage));
    expect(kanban.classifyKanbanColumn({ tags: next })).toBe(column);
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
