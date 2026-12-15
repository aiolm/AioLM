import type * as api from "@/shared/api/types";

/** Consecutive rounds where all calls fail with the same normalized call and error. */
export const IDENTICAL_FAILURE_LIMIT = 3;
/** Consecutive rounds where the same tool(s) fail even with varied arguments. */
export const TOOL_ERROR_STREAK_LIMIT = 4;
/** Consecutive rounds calling the exact same tool/arguments with the exact same result. */
export const NO_PROGRESS_REPEAT_LIMIT = 3;
/** Minimum alternating rounds (A -> B -> A -> B) considered a no-progress cycle. */
export const NO_PROGRESS_CYCLE_ROUNDS = 4;

export type ToolLoopKind =
  | "repeated_failure"
  | "tool_error_streak"
  | "no_progress_repeat"
  | "no_progress_cycle";

export interface ToolLoopDetection {
  kind: ToolLoopKind;
  count: number;
  toolName: string;
  detail?: string;
}

export interface ToolLoopState {
  identicalFailureSignature?: string;
  identicalFailureCount: number;
  failingToolsSignature?: string;
  failingToolsCount: number;
  recentRoundKeys: string[];
}

export function createToolLoopState(): ToolLoopState {
  return {
    identicalFailureCount: 0,
    failingToolsCount: 0,
    recentRoundKeys: [],
  };
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = sortJsonValue(record[key]);
    }
    return sorted;
  }
  return value;
}

function canonicalJson(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "{}";
  try {
    return JSON.stringify(sortJsonValue(JSON.parse(trimmed)));
  } catch {
    return trimmed;
  }
}

function resultDigest(content: string): string {
  const suffix = content.length > 256 ? content.slice(-128) : "";
  return `${content.length}:${content.slice(0, 256)}:${suffix}`;
}

function resultText(message: api.ChatMessage | undefined): string {
  return typeof message?.content === "string" ? message.content : "";
}

/**
 * Evaluates a completed tool batch against prior rounds to catch error streaks,
 * identical failures, repeated no-progress calls, and A -> B -> A -> B cycles
 * without false-positiving on legitimate edit -> test iteration cycles.
 */
export function recordToolLoopRound(
  state: ToolLoopState | undefined,
  calls: readonly api.ChatToolCall[],
  results: readonly api.ChatMessage[],
  displayErrors: readonly (string | undefined)[] = [],
): { nextState: ToolLoopState; detection: ToolLoopDetection | null } {
  const prev = state ?? createToolLoopState();
  if (calls.length === 0) return { nextState: prev, detection: null };

  const primaryTool = calls[0]!.function.name;
  const allFailed = results.length > 0 && results.every((msg) => resultText(msg).startsWith("Error: "));
  const firstDisplayError = displayErrors.find((entry) => typeof entry === "string" && entry.trim())?.trim();
  const firstDetail = firstDisplayError
    ?? (allFailed ? resultText(results[0]).replace(/^Error:\s*/, "").split(/\r?\n/)[0]?.trim() : undefined);

  const roundKey = calls.map((call, idx) =>
    `${call.function.name}:${canonicalJson(call.function.arguments)}=>${resultDigest(resultText(results[idx]))}`,
  ).join("\n");
  const recentRoundKeys = [...prev.recentRoundKeys, roundKey].slice(-6);

  let identicalFailureSignature: string | undefined;
  let identicalFailureCount = 0;
  let failingToolsSignature: string | undefined;
  let failingToolsCount = 0;

  if (allFailed) {
    identicalFailureSignature = calls.map((call, idx) =>
      `${call.function.name}:${canonicalJson(call.function.arguments)}=>${resultText(results[idx]).split(/\r?\n/)[0]?.trim() ?? ""}`,
    ).join("\n");
    identicalFailureCount = prev.identicalFailureSignature === identicalFailureSignature
      ? prev.identicalFailureCount + 1
      : 1;
    failingToolsSignature = Array.from(new Set(calls.map((call) => call.function.name))).sort().join(",");
    failingToolsCount = prev.failingToolsSignature === failingToolsSignature
      ? prev.failingToolsCount + 1
      : 1;
  }

  const nextState: ToolLoopState = {
    identicalFailureSignature,
    identicalFailureCount,
    failingToolsSignature,
    failingToolsCount,
    recentRoundKeys,
  };

  if (allFailed && identicalFailureCount >= IDENTICAL_FAILURE_LIMIT) {
    return {
      nextState,
      detection: {
        kind: "repeated_failure",
        count: identicalFailureCount,
        toolName: primaryTool,
        ...(firstDetail ? { detail: firstDetail } : {}),
      },
    };
  }

  if (allFailed && failingToolsCount >= TOOL_ERROR_STREAK_LIMIT) {
    return {
      nextState,
      detection: {
        kind: "tool_error_streak",
        count: failingToolsCount,
        toolName: primaryTool,
        ...(firstDetail ? { detail: firstDetail } : {}),
      },
    };
  }

  let trailingSame = 0;
  for (let index = recentRoundKeys.length - 1; index >= 0; index -= 1) {
    if (recentRoundKeys[index] !== roundKey) break;
    trailingSame += 1;
  }
  if (trailingSame >= NO_PROGRESS_REPEAT_LIMIT) {
    return {
      nextState,
      detection: {
        kind: "no_progress_repeat",
        count: trailingSame,
        toolName: primaryTool,
      },
    };
  }

  if (recentRoundKeys.length >= NO_PROGRESS_CYCLE_ROUNDS) {
    const n = recentRoundKeys.length;
    if (
      recentRoundKeys[n - 1] === recentRoundKeys[n - 3]
      && recentRoundKeys[n - 2] === recentRoundKeys[n - 4]
      && recentRoundKeys[n - 1] !== recentRoundKeys[n - 2]
    ) {
      return {
        nextState,
        detection: {
          kind: "no_progress_cycle",
          count: NO_PROGRESS_CYCLE_ROUNDS,
          toolName: primaryTool,
        },
      };
    }
  }

  return { nextState, detection: null };
}
