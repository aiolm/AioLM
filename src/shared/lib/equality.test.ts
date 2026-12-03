import { describe, expect, it } from "vitest";
import { sameData, sameJsonValue } from "./equality";

describe("equality helpers", () => {
  it("compares plain JSON values structurally regardless of key order", () => {
    expect(sameJsonValue({ a: 1, b: [true, { x: "y", z: 2 }] }, { b: [true, { z: 2, x: "y" }], a: 1 })).toBe(true);
    expect(sameJsonValue({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    expect(sameJsonValue({ a: undefined }, { b: undefined })).toBe(false);
    expect(sameJsonValue([1, 2], [2, 1])).toBe(false);
    expect(sameJsonValue(null, {})).toBe(false);
  });

  it("keeps sameData key order and definedness checks", () => {
    expect(sameData({ a: 1, b: 2 }, { a: 1, b: 2 })).toBe(true);
    expect(sameData({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(false);
  });
});
