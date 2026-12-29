import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const utils = require("../../public/utils.js") as {
  memoryPassesTaskVisibility: (entry: { tags: unknown }, mode: string) => boolean;
  taskVisibilityForTag: (mode: string, tag: string) => string;
  filterGraphByTaskVisibility: (
    nodes: Array<{ id: string; tags?: unknown }>,
    edges: Array<{ source: string; target: string }>,
    mode: string,
  ) => { nodes: Array<{ id: string }>; edges: Array<{ source: string; target: string }> };
};

const note = { tags: '["work"]' };
const openTask = { tags: '["task","project:sb"]' };
const doneTask = { tags: '["task","task:done"]' };
const doneOnly = { tags: '["task:done"]' };

describe("memoryPassesTaskVisibility", () => {
  it("hides completed tasks and keeps open tasks and notes in exclude-done mode", () => {
    expect(utils.memoryPassesTaskVisibility(note, "exclude-done")).toBe(true);
    expect(utils.memoryPassesTaskVisibility(openTask, "exclude-done")).toBe(true);
    expect(utils.memoryPassesTaskVisibility(doneTask, "exclude-done")).toBe(false);
    expect(utils.memoryPassesTaskVisibility(doneOnly, "exclude-done")).toBe(true);
  });

  it("hides every #task memory in exclude-tasks mode", () => {
    expect(utils.memoryPassesTaskVisibility(note, "exclude-tasks")).toBe(true);
    expect(utils.memoryPassesTaskVisibility(openTask, "exclude-tasks")).toBe(false);
    expect(utils.memoryPassesTaskVisibility(doneTask, "exclude-tasks")).toBe(false);
  });

  it("shows every memory when no mode is given", () => {
    expect(utils.memoryPassesTaskVisibility(doneTask, "")).toBe(true);
    expect(utils.taskVisibilityForTag("", "work")).toBe("all");
  });

  it("shows every memory in include-all mode", () => {
    expect(utils.memoryPassesTaskVisibility(doneTask, "all")).toBe(true);
    expect(utils.memoryPassesTaskVisibility(openTask, "all")).toBe(true);
  });
});

describe("taskVisibilityForTag", () => {
  it("switches to include-all when the tag filter asks for done tasks", () => {
    expect(utils.taskVisibilityForTag("exclude-done", "task:done")).toBe("all");
    expect(utils.taskVisibilityForTag("exclude-tasks", "task:done")).toBe("all");
  });

  it("switches to include-all when the tag filter asks for task under exclude-tasks", () => {
    expect(utils.taskVisibilityForTag("exclude-tasks", "task")).toBe("all");
    expect(utils.taskVisibilityForTag("exclude-done", "task")).toBe("exclude-done");
  });
});

describe("filterGraphByTaskVisibility", () => {
  it("drops completed task nodes and the edges that touched them", () => {
    const nodes = [
      { id: "note", tags: ["work"] },
      { id: "open", tags: ["task"] },
      { id: "done", tags: ["task", "task:done"] },
    ];
    const edges = [
      { source: "note", target: "open" },
      { source: "open", target: "done" },
    ];
    const filtered = utils.filterGraphByTaskVisibility(nodes, edges, "exclude-done");
    expect(filtered.nodes.map((n) => n.id)).toEqual(["note", "open"]);
    expect(filtered.edges).toEqual([{ source: "note", target: "open" }]);
  });
});
