import { describe, expect, it } from "vitest";
import { diffFile } from "./fileDiff";

describe("diffFile", () => {
  it("counts the whole file while capping rendered lines", () => {
    const before = Array.from({ length: 450 }, (_, index) => `line ${index}`).join("\n");
    const current = before.replace("line 20", "changed");
    const result = diffFile(before, current, 10);
    expect(result.additions).toBe(1);
    expect(result.deletions).toBe(1);
    expect(result.lines).toHaveLength(10);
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
