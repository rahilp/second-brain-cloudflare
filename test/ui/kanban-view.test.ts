import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");
const HTML = readFileSync(resolve(ROOT, "public/index.html"), "utf8");

describe("Kanban dashboard markup", () => {
  it("adds a Kanban entry to the rail and to the phone navbar", () => {
    expect(HTML).toMatch(/id="sb-tab-kanban"[^>]*onclick="switchTab\('kanban'\)"/);
    expect(HTML).toMatch(/id="tab-kanban"[^>]*onclick="switchTab\('kanban'\)"/);
    expect(HTML).toContain('id="screen-kanban"');
    expect(HTML).toContain('<script src="js/kanban.js"></script>');
    expect(HTML).toContain('<link rel="stylesheet" href="css/kanban.css" />');
  });

  it("keeps the existing Home, Memories, Projects, and Team tabs", () => {
    expect(HTML).toContain('id="sb-tab-home"');
    expect(HTML).toContain('id="sb-tab-memories"');
    expect(HTML).toContain('id="sb-tab-projects"');
    expect(HTML).toContain('id="sb-tab-team"');
    expect(HTML).toContain('id="screen-home"');
    expect(HTML).toContain('id="screen-memories"');
    expect(HTML).toContain('id="screen-projects"');
    expect(HTML).toContain('id="screen-team"');
  });

  it("exposes project, tag, and text filters plus a quick-add form", () => {
    expect(HTML).toContain('id="kanban-search"');
    expect(HTML).toContain('id="kanban-project-filter"');
    expect(HTML).toContain('id="kanban-tag-filter"');
    expect(HTML).toContain('id="kanban-add-input"');
    expect(HTML).toContain('id="kanban-board"');
  });
});
