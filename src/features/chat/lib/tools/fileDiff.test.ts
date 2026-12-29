import { describe, expect, it } from "vitest";
import { diffFile } from "./fileDiff";

describe("diffFile", () => {
  it("counts the whole file while capping rendered lines and keeping late edits visible", () => {
    const before = Array.from({ length: 480 }, (_, index) => `line ${index}`).join("\n");
    const current = before.replace("line 450", "changed");
    const result = diffFile(before, current, 20);
    expect(result.additions).toBe(1);
    expect(result.deletions).toBe(1);
    expect(result.wholeReplacement).toBe(false);
    expect(result.lines.some((line) => line.kind === "added" && line.text === "changed")).toBe(true);
    expect(result.lines.some((line) => line.kind === "removed" && line.text === "line 450")).toBe(true);
  });

  it("keeps localized edits exact in files larger than 500 lines", () => {
    const before = Array.from({ length: 600 }, (_, index) => `line ${index}`).join("\n");
    const current = before.replace("line 300", "updated");
    const result = diffFile(before, current);
    expect(result.wholeReplacement).toBe(false);
    expect(result.additions).toBe(1);
    expect(result.deletions).toBe(1);
    expect(result.lines.some((line) => line.kind === "added" && line.text === "updated")).toBe(true);
  });

  it("keeps large created files exact using the full preview budget", () => {
    const created = Array.from({ length: 450 }, () => "x".repeat(600)).join("\n");
    const result = diffFile("", created, 400);
    expect(result.wholeReplacement).toBe(false);
    expect(result.additions).toBe(450);
    expect(result.deletions).toBe(0);
    expect(result.lines).toHaveLength(400);
    expect(result.truncated).toBe(true);
  });

  it("treats an empty file as zero lines, including a created file", () => {
    expect(diffFile("", "new")).toMatchObject({ additions: 1, deletions: 0 });
    expect(diffFile("", "")).toMatchObject({ additions: 0, deletions: 0, lines: [] });
  });

  it("does not count a final line break as another line", () => {
    expect(diffFile("", "new\n")).toMatchObject({ additions: 1, deletions: 0 });
    expect(diffFile("new\n", "new")).toMatchObject({ additions: 0, deletions: 0 });
    expect(diffFile("\n", "\n")).toMatchObject({ additions: 0, deletions: 0 });
  });

  it("marks truncation when one side exceeds its preview share", () => {
    const before = Array.from({ length: 300 }, () => "x".repeat(1000)).join("\n");
    const current = Array.from({ length: 100 }, () => "y".repeat(1000)).join("\n");
    const result = diffFile(before, current, 400);
    expect(result.wholeReplacement).toBe(true);
    expect(result.truncated).toBe(true);
  });

  it("bounds large-input previews without losing whole-file counts", () => {
    const before = Array.from({ length: 1000 }, () => "x".repeat(300)).join("\n");
    const current = Array.from({ length: 1000 }, () => "y".repeat(300)).join("\n");
    const result = diffFile(before, current, 20);
    expect(result.wholeReplacement).toBe(true);
    expect(result.lines.length).toBeLessThanOrEqual(20);
    expect(result.additions).toBe(1000);
    expect(result.deletions).toBe(1000);
    expect(result.truncated).toBe(true);
  });
});
