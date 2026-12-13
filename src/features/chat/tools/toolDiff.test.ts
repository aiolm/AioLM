import { describe, expect, it } from "vitest";
import { diffLines } from "./toolDiff";

describe("diffLines", () => {
  it("marks only the lines that changed", () => {
    expect(diffLines("a\nb\nc", "a\nB\nc\nd")).toEqual([
      { kind: "same", text: "a" },
      { kind: "removed", text: "b" },
      { kind: "added", text: "B" },
      { kind: "same", text: "c" },
      { kind: "added", text: "d" },
    ]);
  });

  it("treats CRLF and LF lines alike", () => {
    expect(diffLines("a\r\nb", "a\nb").every((line) => line.kind === "same")).toBe(true);
  });

  it("falls back to whole replacement for very large inputs", () => {
    const big = Array.from({ length: 600 }, (_, index) => `line ${index}`).join("\n");
    const lines = diffLines(big, `${big}\nmore`);
    expect(lines.filter((line) => line.kind === "removed")).toHaveLength(600);
    expect(lines.filter((line) => line.kind === "added")).toHaveLength(601);
  });
});
