import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");

const FILES = [
  "CONTRIBUTING.md",
  "SECURITY.md",
  "CODE_OF_CONDUCT.md",
  ".github/ISSUE_TEMPLATE/bug_report.yml",
  ".github/ISSUE_TEMPLATE/feature_request.yml",
  ".github/ISSUE_TEMPLATE/config.yml",
  ".github/pull_request_template.md",
];

describe("community health files", () => {
  it.each(FILES)("%s is present", (file) => {
    const text = readFileSync(resolve(ROOT, file), "utf8");
    expect(text.trim().length).toBeGreaterThan(0);
  });

  it("keeps vulnerability reports off the public issue tracker", () => {
    const text = readFileSync(resolve(ROOT, "SECURITY.md"), "utf8");
    expect(text).toContain("Do not open a public issue");
    expect(text).toContain(
      "https://github.com/rahilp/second-brain-cloudflare/security/advisories/new",
    );
    expect(text).not.toMatch(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  });

  it("uses Contributor Covenant 2.1 without a contact placeholder", () => {
    const text = readFileSync(resolve(ROOT, "CODE_OF_CONDUCT.md"), "utf8");
    expect(text).toContain("version 2.1");
    expect(text).toContain("https://www.contributor-covenant.org/version/2/1/code_of_conduct.html");
    expect(text).toContain("https://github.com/contact/report-content");
    expect(text).not.toMatch(/INSERT CONTACT/i);
    expect(text).not.toMatch(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  });

  it("does not add an issue-template contact link", () => {
    const text = readFileSync(resolve(ROOT, ".github/ISSUE_TEMPLATE/config.yml"), "utf8");
    expect(text).toContain("blank_issues_enabled: true");
    expect(text).not.toMatch(/contact_links/i);
  });
});
