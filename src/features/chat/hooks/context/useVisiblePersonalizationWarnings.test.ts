import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { dismissPersonalizationWarnings, resetPersonalizationWarningDismissalForTests } from "../../lib/context/personalizationWarningDismissal";
import { useVisiblePersonalizationWarnings } from "./useVisiblePersonalizationWarnings";

const instruction = "synthetic/AGENTS.md is not UTF-8 text.";
const skill = "Skill skipped: synthetic/huge/SKILL.md is larger than 64 KiB.";

beforeEach(() => {
  act(() => resetPersonalizationWarningDismissalForTests());
});

describe("personalization warning dismissal", () => {
  it("hides the picker's longer list and the turn's shorter list together", () => {
    const picker = renderHook(() => useVisiblePersonalizationWarnings([instruction, skill]));
    const turn = renderHook(() => useVisiblePersonalizationWarnings([instruction]));
    expect(picker.result.current).toEqual([instruction, skill]);
    expect(turn.result.current).toEqual([instruction]);

    act(() => dismissPersonalizationWarnings([instruction, skill]));
    expect(picker.result.current).toEqual([]);
    expect(turn.result.current).toEqual([]);
  });

  it("keeps the picker's list while it holds a warning dismissed nowhere, and shows a new warning again", () => {
    const { result, rerender } = renderHook(({ warnings }) => useVisiblePersonalizationWarnings(warnings), {
      initialProps: { warnings: [instruction, skill] },
    });
    act(() => dismissPersonalizationWarnings([instruction]));
    expect(result.current).toEqual([instruction, skill]);

    act(() => dismissPersonalizationWarnings([instruction, skill]));
    expect(result.current).toEqual([]);

    const next = "Skill skipped: synthetic/other/SKILL.md is not UTF-8 text.";
    rerender({ warnings: [instruction, next] });
    expect(result.current).toEqual([instruction, next]);
  });
});
