import { describe, expect, it } from "vitest";
import type * as api from "@/shared/api/types";
import {
  createToolLoopState,
  IDENTICAL_FAILURE_LIMIT,
  NO_PROGRESS_CYCLE_ROUNDS,
  NO_PROGRESS_REPEAT_LIMIT,
  recordToolLoopRound,
  TOOL_ERROR_STREAK_LIMIT,
  type ToolLoopState,
} from "./toolLoopGuard";

function call(id: string, name: string, args: unknown): api.ChatToolCall {
  return {
    id,
    type: "function",
    function: {
      name,
      arguments: typeof args === "string" ? args : JSON.stringify(args),
    },
  };
}

function toolResult(id: string, name: string, content: string): api.ChatMessage {
  return { role: "tool", tool_call_id: id, name, content };
}

describe("toolLoopGuard", () => {
  it("normalizes JSON key ordering to detect repeated identical failures", () => {
    let state: ToolLoopState = createToolLoopState();
    const variations = [
      JSON.stringify({ url: "https://example.invalid/", offset: 0 }),
      JSON.stringify({ offset: 0, url: "https://example.invalid/" }),
      JSON.stringify({ url: "https://example.invalid/", offset: 0 }),
    ];

    let detected = null;
    for (let idx = 0; idx < IDENTICAL_FAILURE_LIMIT; idx += 1) {
      const c = call(`call-${idx}`, "aiolm_web_fetch", variations[idx]!);
      const r = toolResult(c.id, "aiolm_web_fetch", "Error: HTTP 503");
      const out = recordToolLoopRound(state, [c], [r], ["Service unavailable"]);
      state = out.nextState;
      detected = out.detection;
      if (idx < IDENTICAL_FAILURE_LIMIT - 1) expect(detected).toBeNull();
    }

    expect(detected).toEqual({
      kind: "repeated_failure",
      count: IDENTICAL_FAILURE_LIMIT,
      toolName: "aiolm_web_fetch",
      detail: "Service unavailable",
    });
  });

  it("detects same-tool error streaks even when arguments vary across rounds", () => {
    let state: ToolLoopState = createToolLoopState();
    let detected = null;

    for (let idx = 0; idx < TOOL_ERROR_STREAK_LIMIT; idx += 1) {
      const c = call(`search-${idx}`, "aiolm_web_search", { query: `attempt ${idx}` });
      const r = toolResult(c.id, "aiolm_web_search", `Error: request timed out (${idx})`);
      const out = recordToolLoopRound(state, [c], [r]);
      state = out.nextState;
      detected = out.detection;
      if (idx < TOOL_ERROR_STREAK_LIMIT - 1) expect(detected).toBeNull();
    }

    expect(detected).toEqual({
      kind: "tool_error_streak",
      count: TOOL_ERROR_STREAK_LIMIT,
      toolName: "aiolm_web_search",
      detail: `request timed out (${TOOL_ERROR_STREAK_LIMIT - 1})`,
    });
  });

  it("resets error streaks when an intervening edit succeeds between failing test runs", () => {
    let state: ToolLoopState = createToolLoopState();
    const step = (name: string, args: Record<string, unknown>, content: string) => {
      const c = call("c", name, args);
      const r = toolResult("c", name, content);
      const out = recordToolLoopRound(state, [c], [r]);
      state = out.nextState;
      expect(out.detection).toBeNull();
    };

    step("aiolm_run_command", { command: "npm test" }, "Error: test 1 failed");
    step("aiolm_edit_file", { path: "a.ts", old_string: "1", new_string: "2" }, "Updated a.ts");
    step("aiolm_run_command", { command: "npm test" }, "Error: test 2 failed");
    step("aiolm_edit_file", { path: "a.ts", old_string: "2", new_string: "3" }, "Updated a.ts");
    step("aiolm_run_command", { command: "npm test" }, "Error: test 3 failed");
    step("aiolm_edit_file", { path: "a.ts", old_string: "3", new_string: "4" }, "Updated a.ts");
    step("aiolm_run_command", { command: "npm test" }, "Error: test 4 failed");
    step("aiolm_run_command", { command: "npm test" }, "Error: test 5 failed");
  });

  it("detects identical no-progress repeats while allowing distinct progress calls", () => {
    let state: ToolLoopState = createToolLoopState();

    // Distinct directories make progress and never trigger.
    for (let idx = 0; idx < 5; idx += 1) {
      const c = call(`d-${idx}`, "aiolm_list_directory", { path: `dir-${idx}` });
      const r = toolResult(c.id, "aiolm_list_directory", `listing ${idx}`);
      const out = recordToolLoopRound(state, [c], [r]);
      state = out.nextState;
      expect(out.detection).toBeNull();
    }

    // Repeating the same call and result three times triggers no_progress_repeat.
    let detected = null;
    for (let idx = 0; idx < NO_PROGRESS_REPEAT_LIMIT; idx += 1) {
      const c = call(`same-${idx}`, "aiolm_list_directory", {});
      const r = toolResult(c.id, "aiolm_list_directory", "empty");
      const out = recordToolLoopRound(state, [c], [r]);
      state = out.nextState;
      detected = out.detection;
      if (idx < NO_PROGRESS_REPEAT_LIMIT - 1) expect(detected).toBeNull();
    }

    expect(detected).toEqual({
      kind: "no_progress_repeat",
      count: NO_PROGRESS_REPEAT_LIMIT,
      toolName: "aiolm_list_directory",
    });
  });

  it("detects alternating A -> B -> A -> B no-progress cycles", () => {
    let state: ToolLoopState = createToolLoopState();
    const pairs = [
      { name: "aiolm_read_file", args: { path: "a.txt" }, output: "contents of a" },
      { name: "aiolm_read_file", args: { path: "b.txt" }, output: "contents of b" },
      { name: "aiolm_read_file", args: { path: "a.txt" }, output: "contents of a" },
      { name: "aiolm_read_file", args: { path: "b.txt" }, output: "contents of b" },
    ];

    let detected = null;
    for (let idx = 0; idx < pairs.length; idx += 1) {
      const entry = pairs[idx]!;
      const c = call(`c-${idx}`, entry.name, entry.args);
      const r = toolResult(c.id, entry.name, entry.output);
      const out = recordToolLoopRound(state, [c], [r]);
      state = out.nextState;
      detected = out.detection;
      if (idx < NO_PROGRESS_CYCLE_ROUNDS - 1) expect(detected).toBeNull();
    }

    expect(detected).toEqual({
      kind: "no_progress_cycle",
      count: NO_PROGRESS_CYCLE_ROUNDS,
      toolName: "aiolm_read_file",
    });
  });
});
