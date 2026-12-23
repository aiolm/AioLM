import { describe, expect, it } from "vitest";
import { PASTE_COLLAPSE_MIN_CHARS, PASTE_COLLAPSE_MIN_LINES, shouldCollapsePaste } from "./pastedBlocks";

describe("long paste collapse", () => {
  it("uses character and normalized line thresholds", () => {
    expect(shouldCollapsePaste("a".repeat(PASTE_COLLAPSE_MIN_CHARS - 1))).toBe(false);
    expect(shouldCollapsePaste("a".repeat(PASTE_COLLAPSE_MIN_CHARS))).toBe(true);
    expect(shouldCollapsePaste(Array.from({ length: PASTE_COLLAPSE_MIN_LINES - 1 }, () => "line").join("\n"))).toBe(false);
    expect(shouldCollapsePaste(Array.from({ length: PASTE_COLLAPSE_MIN_LINES }, () => "line").join("\r\n"))).toBe(true);
  });

  it("keeps an in-sentence paste inline but allows edge pastes", () => {
    const long = "a".repeat(PASTE_COLLAPSE_MIN_CHARS);
    expect(shouldCollapsePaste(long, "before", "after")).toBe(false);
    expect(shouldCollapsePaste(long, "before", "  ")).toBe(true);
    expect(shouldCollapsePaste(long, "  ", "after")).toBe(true);
  });
});
