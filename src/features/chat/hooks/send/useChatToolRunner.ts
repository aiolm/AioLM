import { useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import * as api from "@/shared/api/index";
import { chatToolCall, chatWebCall, type ChatToolOutcome } from "@/shared/api/chatTools";
import { ipcErrorCode, isIpcErrorKind } from "@/shared/api/ipcError";
import type { ChatHistoryMessage, ChatToolActivity } from "@/shared/api/types/conversations";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import { translate } from "@/shared/i18n/i18nUnified";
import { chatPersonalizationText } from "../../copy/chatPersonalizationCopy";
import { estimateRequestTokens, estimateToolDefinitionsTokens } from "../../lib/chatUtils";
import { answerSkillToolCall, SKILL_TOOL_NAME } from "../../lib/context/chatPersonalization";
import { isFileTool, isWebTool, summarizeToolCall } from "../../lib/context/builtinTools";
import { chatToolCopy, fillToolCopy } from "../../copy/chatToolCopy";
import { MAX_TOOL_ROUNDS, type ChatTurnSnapshot } from "../../lib/send/chatSendOptions";
import { resolveDetectedToolCall } from "../../lib/send/chatSendHelpers";
import { createToolLoopState, recordToolLoopRound } from "../../lib/send/toolLoopGuard";
import type { ChatPhase, FailedRequest, PausedToolCheckpoint, PendingToolCall, ToolBatch } from "../../lib/send/chatSendTypes";
import { serializeMcpToolResult } from "../../lib/send/mcpToolResult";
import { pruneToolResults } from "../../lib/send/chatCompaction";
import { isKnownLimit, SUMMARY_THRESHOLD } from "../../lib/context/contextLimit";
import { chatContextCopy, fillContextCopy } from "../../copy/chatContextCopy";

/** Room a tool follow-up must leave for the model's answer. */
const ANSWER_ROOM_TOKENS = 256;

export { MAX_TOOL_ROUNDS };
/** The start of a result kept on its activity row. */
const ACTIVITY_OUTPUT_LIMIT = 8 * 1024;

const WEB_PROVIDER_FAILURE_CODES = new Set([
  "web_search_duckduckgo_refused",
  "web_search_disabled",
  "web_search_key_missing",
  "web_search_key_refused",
  "web_search_rate_limited",
  "web_search_searxng_missing",
]);

function webToolDisplayError(caught: unknown, copy: (typeof chatToolCopy)[Locale]): string {
  switch (ipcErrorCode(caught)) {
    case "web_search_duckduckgo_refused": return copy.webErrors.duckduckgoRefused;
    case "web_search_disabled": return copy.webErrors.webDisabled;
    case "web_search_key_missing": return copy.webErrors.keyMissing;
    case "web_search_key_refused": return copy.webErrors.keyRefused;
    case "web_search_rate_limited": return copy.webErrors.rateLimited;
    case "web_search_searxng_missing": return copy.webErrors.searxngMissing;
    default: return errorText(caught);
  }
}

function isWebSearchProviderUnavailable(name: string, caught: unknown): boolean {
  const code = ipcErrorCode(caught);
  if (code === "web_search_disabled") return true;
  if (name !== "aiolm_web_search") return false;
  if (code && WEB_PROVIDER_FAILURE_CODES.has(code)) return true;
  return isIpcErrorKind(caught, "unavailable") || isIpcErrorKind(caught, "busy") || isIpcErrorKind(caught, "denied");
}

function isBlockedByWebUnavailable(name: string, turn: ChatTurnSnapshot): boolean {
  return !!turn.webSearchUnavailable
    && (name === "aiolm_web_search" || (turn.webSearchUnavailable.disableFetch === true && name === "aiolm_web_fetch"));
}

function webUnavailableModelContent(name: string, modelError: string): string {
  return `Error: ${modelError}\nWeb search is unavailable for the rest of this reply. Do not call ${name} again; explain this to the user or answer without web search.`;
}

function appendToolNote(messages: api.ChatMessage[], note: string): void {
  const last = messages.at(-1);
  if (last && typeof last.content === "string") {
    messages[messages.length - 1] = { ...last, content: `${last.content}\n\n${note}` };
  }
}

type Step =
  | { kind: "result"; content: string; displayError?: string }
  | { kind: "pending"; pending: PendingToolCall };

type NativeResult = { content: string; patch: Partial<ChatToolActivity> } | { pending: PendingToolCall };

/** The file tools whose changes a reply can undo; commands are not covered. */
const UNDOABLE_TOOLS = new Set(["aiolm_write_file", "aiolm_edit_file"]);

/** The files and exit code a finished file or command call reports for its row. */
function nativeFiles(outcome: Extract<ChatToolOutcome, { status: "done" }>): Partial<ChatToolActivity> {
  return {
    ...(outcome.files?.length ? { files: outcome.files } : {}),
    ...(typeof outcome.exit_code === "number" ? { exitCode: outcome.exit_code } : {}),
  };
}

/**
 * Who answers a call. Reading a listed skill and the file tools run here; a
 * name the turn's MCP catalog offers always goes to MCP.
 */
export function toolSource(name: string, turn: ChatTurnSnapshot): ChatToolActivity["source"] {
  if (turn.toolEntries.has(name)) return "mcp";
  if (name === SKILL_TOOL_NAME && turn.personalization?.catalog.length) return "skill";
  if (turn.fileTools && isFileTool(name)) return "builtin";
  if (turn.webTools && isWebTool(name)) return "web";
  return "mcp";
}

function parseArguments(call: api.ChatToolCall): Record<string, unknown> | null {
  try {
    const value: unknown = call.function.arguments.trim() ? JSON.parse(call.function.arguments) : {};
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function errorText(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}

function isCancellation(caught: unknown, signal: AbortSignal): boolean {
  return signal.aborted || isIpcErrorKind(caught, "cancelled") || (caught instanceof DOMException && caught.name === "AbortError");
}

/**
 * Runs a reply's tool calls in order and continues the reply with their
 * results. Reading a skill and built-in calls the native side allows run at
 * once; an MCP call, or a built-in call the native side wants approved, waits
 * on the approval card and resumes the batch once answered.
 */
export function useChatToolRunner({ phase, ctrlRef, turnGeneration, failedRef, turnRef, releaseActivity, onPauseTelemetry, onResumeTelemetry, setAborting, setReplyInProgress, setPhase, setMsgs, setError, setContextWarning, sendFollowup, locale }: {
  phase: ChatPhase;
  ctrlRef: MutableRefObject<AbortController | null>;
  turnGeneration: MutableRefObject<number>;
  failedRef: MutableRefObject<FailedRequest | null>;
  turnRef: MutableRefObject<ChatTurnSnapshot | null>;
  releaseActivity: () => void;
  onPauseTelemetry?: () => void;
  onResumeTelemetry?: () => void;
  setAborting: Dispatch<SetStateAction<boolean>>;
  setReplyInProgress: Dispatch<SetStateAction<boolean>>;
  setPhase: Dispatch<SetStateAction<ChatPhase>>;
  setMsgs: Dispatch<SetStateAction<ChatHistoryMessage[]>>;
  setError: Dispatch<SetStateAction<string | null>>;
  setContextWarning: Dispatch<SetStateAction<string | null>>;
  sendFollowup: (history: api.ChatMessage[]) => Promise<void>;
  locale: Locale;
}) {
  const [pendingToolCall, setPendingToolCall] = useState<PendingToolCall | null>(null);
  const [toolCheckpoint, setToolCheckpoint] = useState<PausedToolCheckpoint | null>(null);
  const [toolCallInProgress, setToolCallInProgress] = useState(false);
  /** The batch a pending approval belongs to. */
  const batchRef = useRef<ToolBatch | null>(null);
  const checkpointRef = useRef<{
    checkpoint: PausedToolCheckpoint;
    followup: api.ChatMessage[];
    protectFrom: number;
    limit: ToolBatch["limit"];
    scale: number;
    skillName?: string;
    calls: api.ChatToolCall[];
  } | null>(null);
  const copy = chatToolCopy[locale];

  const updateActivity = (generation: number, id: string, patch: Partial<ChatToolActivity>) => {
    setMsgs((current) => {
      if (generation !== turnGeneration.current) return current;
      const last = current.at(-1);
      if (last?.role !== "assistant" || !last.tools?.some((row) => row.id === id)) return current;
      return [...current.slice(0, -1), { ...last, tools: last.tools.map((row) => row.id === id ? { ...row, ...patch } : row) }];
    });
  };

  /**
   * A reply that wrote or edited a file can be undone. The first request's
   * record names it: undoing that also undoes every later one of the reply.
   */
  const markFileChanges = (generation: number, turn: ChatTurnSnapshot, name: string) => {
    if (!UNDOABLE_TOOLS.has(name)) return;
    setMsgs((current) => {
      if (generation !== turnGeneration.current) return current;
      const last = current.at(-1);
      if (last?.role !== "assistant" || (last.fileChanges && !last.fileChanges.undone)) return current;
      return [...current.slice(0, -1), { ...last, fileChanges: { turnId: turn.id } }];
    });
  };

  const addActivity = (generation: number, row: ChatToolActivity) => {
    setMsgs((current) => {
      if (generation !== turnGeneration.current) return current;
      const last = current.at(-1);
      if (last?.role !== "assistant") return current;
      // The text and reasoning written before the calls move onto their first row,
      // so they stay in place when the continued reply replaces them.
      const content = row.note && last.content.trim() === row.note ? "" : last.content;
      const reasoning = row.reasoning && last.reasoning === row.reasoning ? "" : last.reasoning;
      return [...current.slice(0, -1), { ...last, content, reasoning, tools: [...(last.tools ?? []), row] }];
    });
  };

  /** Starts the row for the call at `index` and returns its id. */
  const beginRow = (batch: ToolBatch, index: number, turn: ChatTurnSnapshot, generation: number, status: ChatToolActivity["status"] = "running") => {
    const existing = batch.activityIds[index];
    if (existing) {
      updateActivity(generation, existing, { status, startedAt: Date.now() });
      return existing;
    }
    const call = batch.calls[index]!;
    const id = `${call.id}:${crypto.randomUUID()}`;
    batch.activityIds[index] = id;
    const argumentsValue = parseArguments(call) ?? {};
    const source = toolSource(call.function.name, turn);
    const entry = turn.toolEntries.get(call.function.name);
    const summary = source === "mcp" && entry ? `${entry.serverName} · ${entry.tool.name}` : summarizeToolCall(call.function.name, argumentsValue);
    addActivity(generation, {
      id, name: call.function.name, source, summary, status, startedAt: Date.now(),
      ...(index === 0 && batch.note ? { note: batch.note } : {}),
      ...(index === 0 && batch.reasoning ? { reasoning: batch.reasoning } : {}),
    });
    return id;
  };

  const finishRow = (generation: number, id: string, startedAt: number, patch: Partial<ChatToolActivity>) => {
    updateActivity(generation, id, { durationMs: Math.max(0, Date.now() - startedAt), ...patch });
  };

  /**
   * A call the native side runs. A failure is reported to the model so it can
   * correct the call; Stop cancels the native call by its id.
   */
  const runNative = async (
    batch: ToolBatch, index: number, turn: ChatTurnSnapshot, signal: AbortSignal, generation: number,
    run: (argumentsValue: Record<string, unknown>, callId: string) => Promise<NativeResult>,
    onError?: (caught: unknown) => { displayError: string; content: string },
  ): Promise<Step> => {
    const startedAt = Date.now();
    const id = beginRow(batch, index, turn, generation);
    const argumentsValue = parseArguments(batch.calls[index]!);
    if (!argumentsValue) {
      finishRow(generation, id, startedAt, { status: "failed", error: "invalid JSON arguments" });
      return { kind: "result", content: "Error: the arguments were not a valid JSON object. Call the tool again with valid JSON.", displayError: "invalid JSON arguments" };
    }
    const callId = crypto.randomUUID();
    const cancel = () => { void api.mcpCancelToolCall(callId).catch(() => undefined); };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const result = await run(argumentsValue, callId);
      signal.throwIfAborted();
      if ("pending" in result) {
        updateActivity(generation, id, { status: "waiting" });
        return { kind: "pending", pending: result.pending };
      }
      finishRow(generation, id, startedAt, { status: "done", output: result.content.slice(0, ACTIVITY_OUTPUT_LIMIT), ...result.patch });
      return { kind: "result", content: result.content };
    } catch (caught) {
      if (isCancellation(caught, signal)) throw caught;
      const mapped = onError ? onError(caught) : { displayError: errorText(caught), content: `Error: ${errorText(caught)}` };
      finishRow(generation, id, startedAt, { status: "failed", error: mapped.displayError });
      return { kind: "result", content: mapped.content, displayError: mapped.displayError };
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  };

  /** One call of the batch: its result, or the approval it waits on. */
  const runCall = async (batch: ToolBatch, index: number, turn: ChatTurnSnapshot, signal: AbortSignal, generation: number): Promise<Step> => {
    const call = batch.calls[index]!;
    const name = call.function.name;
    const source = toolSource(name, turn);
    const startedAt = Date.now();
    if (source === "skill") {
      const id = beginRow(batch, index, turn, generation);
      const answer = await answerSkillToolCall(call, turn.personalization!);
      signal.throwIfAborted();
      batch.skillName = answer.skill?.name ?? batch.skillName;
      const summary = answer.skill ? (answer.path !== undefined ? `${answer.skill.name} · ${answer.path || "/"}` : answer.skill.name) : name;
      finishRow(generation, id, startedAt, { status: "done", summary });
      return { kind: "result", content: answer.content };
    }
    if (source === "builtin") {
      return runNative(batch, index, turn, signal, generation, async (argumentsValue, callId) => {
        if (!turn.threadId) throw new Error("no conversation to run the tool in");
        const outcome = await chatToolCall(turn.threadId, name, argumentsValue, callId, false, false, turn.id);
        if (outcome.status === "approval_required") {
          return { pending: { kind: "builtin", toolName: name, call, argumentsValue, request: outcome.request } };
        }
        markFileChanges(generation, turn, name);
        return { content: outcome.content, patch: nativeFiles(outcome) };
      });
    }
    if (source === "web") {
      if (isBlockedByWebUnavailable(name, turn)) {
        const unavailable = turn.webSearchUnavailable!;
        const id = beginRow(batch, index, turn, generation);
        finishRow(generation, id, startedAt, { status: "failed", durationMs: 0, error: unavailable.display });
        return { kind: "result", content: webUnavailableModelContent(name, unavailable.model), displayError: unavailable.display };
      }
      // Web search runs without asking once the user turned it on.
      return runNative(batch, index, turn, signal, generation, async (argumentsValue, callId) => {
        const outcome = await chatWebCall(name, argumentsValue, callId);
        return { content: outcome.content, patch: outcome.links.length ? { links: outcome.links } : {} };
      }, (caught) => {
        const displayError = webToolDisplayError(caught, copy);
        const modelError = errorText(caught);
        if (isWebSearchProviderUnavailable(name, caught)) {
          const disableFetch = ipcErrorCode(caught) === "web_search_disabled";
          turn.webSearchUnavailable = { display: displayError, model: modelError, disableFetch };
          turn.tools = turn.tools.filter((tool) => tool.function.name !== "aiolm_web_search"
            && (!disableFetch || tool.function.name !== "aiolm_web_fetch"));
          return { displayError, content: webUnavailableModelContent(name, modelError) };
        }
        return { displayError, content: `Error: ${modelError}` };
      });
    }
    // Every MCP call is approved by the user; an unknown name fails the turn.
    const pending = resolveDetectedToolCall(call, turn.toolEntries);
    beginRow(batch, index, turn, generation, "waiting");
    return { kind: "pending", pending };
  };

  /** `wrap` reports a tool's own failure; the runner's own refusals read as they are. */
  const failBatch = (caught: unknown, signal: AbortSignal, generation: number, wrap = false) => {
    if (generation !== turnGeneration.current) return;
    batchRef.current = null;
    checkpointRef.current = null;
    setToolCheckpoint(null);
    releaseActivity();
    turnRef.current = null;
    ctrlRef.current = null;
    setAborting(false);
    setToolCallInProgress(false);
    setReplyInProgress(false);
    setPhase("idle");
    // Recorded from what the app saw, not from a finish reason the runtime may omit.
    const cancelled = isCancellation(caught, signal);
    const toolRound = cancelled ? "cancelled" as const : "failed" as const;
    const finishedAt = Date.now();
    setMsgs((current) => {
      if (generation !== turnGeneration.current) return current;
      const last = current.at(-1);
      if (last?.role !== "assistant") return current;
      const tools = last.tools?.map((row) => row.status === "running" || row.status === "waiting" ? { ...row, status: toolRound === "cancelled" ? "cancelled" as const : "failed" as const } : row);
      return [...current.slice(0, -1), { ...last, toolRound, createdAt: finishedAt, ...(tools ? { tools } : {}) }];
    });
    if (!cancelled) setError(wrap ? translate(locale, "chat.mcpCallFailed", { error: errorText(caught) }) : errorText(caught));
  };

  /** Prunes older tool outputs if needed and verifies the follow-up still leaves room for an answer. */
  const fitFollowupToBudget = (
    followupInput: api.ChatMessage[],
    protectFrom: number,
    requestTools: api.ChatToolDefinition[],
    limit: ToolBatch["limit"],
    scale: number,
    skillName?: string,
    calls?: readonly api.ChatToolCall[],
  ): api.ChatMessage[] => {
    let followup = followupInput;
    const known = isKnownLimit(limit);
    const budget = Math.floor(limit.size * SUMMARY_THRESHOLD);
    const toolsTokens = estimateToolDefinitionsTokens(requestTools);
    const projected = Math.ceil(estimateRequestTokens(followup, requestTools) * scale);
    if (known && projected > budget) {
      const pruned = pruneToolResults(followup, protectFrom, Math.max(0, budget / scale - toolsTokens));
      if (pruned.pruned > 0) {
        followup = pruned.messages;
        setContextWarning(fillContextCopy(chatContextCopy[locale].toolResultsPruned, { count: pruned.pruned }));
      }
    }
    const followupTokens = Math.ceil(estimateRequestTokens(followup, requestTools) * scale);
    if (known && followupTokens > limit.size - ANSWER_ROOM_TOKENS) {
      const skill = calls?.length === 1 && calls[0]!.function.name === SKILL_TOOL_NAME;
      throw new Error(skill
        ? chatPersonalizationText(locale, "skillTooLarge", { name: skillName ?? SKILL_TOOL_NAME, tokens: followupTokens, budget: limit.size })
        : fillToolCopy(copy.resultTooLarge, { tokens: followupTokens, budget: limit.size }));
    }
    return followup;
  };

  /**
   * Sends the calls and their results back so the model can continue, or pauses
   * at a checkpoint when a loop is detected or the configured round budget is hit.
   */
  const finishBatch = async (batch: ToolBatch, turn: ChatTurnSnapshot) => {
    const rawFollowup: api.ChatMessage[] = [
      ...batch.history,
      { role: "assistant", content: "", tool_calls: batch.calls },
      ...batch.results,
    ];
    const nextRounds = turn.toolRounds + 1;
    const loop = recordToolLoopRound(turn.loopState, batch.calls, batch.results, batch.displayErrors ?? []);
    const hitLoop = loop.detection !== null;
    const hitRoundLimit = turn.toolRoundBudget > 0 && nextRounds >= turn.toolRoundBudget;

    if (hitLoop || hitRoundLimit) {
      const fittedForPause = fitFollowupToBudget(rawFollowup, batch.history.length, [], batch.limit, batch.scale, batch.skillName, batch.calls);
      turn.loopState = loop.nextState;
      turn.toolRounds = nextRounds;
      const checkpoint: PausedToolCheckpoint = hitLoop && loop.detection
        ? {
            reason: "loop_detected",
            roundsCompleted: nextRounds,
            continueRounds: turn.toolRoundLimit,
            loopKind: loop.detection.kind,
            loopCount: loop.detection.count,
            toolName: loop.detection.toolName,
            ...(loop.detection.detail ? { detail: loop.detection.detail } : {}),
          }
        : {
            reason: "round_limit",
            roundsCompleted: nextRounds,
            continueRounds: turn.toolRoundLimit,
          };
      checkpointRef.current = {
        checkpoint,
        followup: fittedForPause,
        protectFrom: batch.history.length,
        limit: batch.limit,
        scale: batch.scale,
        skillName: batch.skillName,
        calls: batch.calls,
      };
      batchRef.current = null;
      ctrlRef.current = null;
      setToolCallInProgress(false);
      setReplyInProgress(false);
      setToolCheckpoint(checkpoint);
      onPauseTelemetry?.();
      setPhase("idle");
      return;
    }

    const followup = fitFollowupToBudget(rawFollowup, batch.history.length, turn.tools, batch.limit, batch.scale, batch.skillName, batch.calls);
    turn.loopState = loop.nextState;
    turn.toolRounds = nextRounds;
    await sendFollowup(followup);
  };

  /** Runs the batch from its next call; returns once it finishes or waits. */
  const runToolBatch = async (batch: ToolBatch): Promise<void> => {
    const turn = turnRef.current;
    if (!turn) {
      releaseActivity();
      return;
    }
    const generation = turnGeneration.current;
    const controller = new AbortController();
    ctrlRef.current = controller;
    if (batch.next === 0) {
      if (turn.webSearchUnavailable && batch.calls.length > 0 && batch.calls.every((call) => isBlockedByWebUnavailable(call.function.name, turn))) {
        failBatch(new Error(turn.webSearchUnavailable.display), controller.signal, generation);
        return;
      }
      if (turn.toolsDisabledForWrapup) {
        failBatch(new Error(turn.wrapupError ?? fillToolCopy(copy.roundLimit, { count: turn.toolRounds || turn.toolRoundLimit || MAX_TOOL_ROUNDS })), controller.signal, generation);
        return;
      }
      if (turn.toolRoundBudget > 0 && turn.toolRounds >= turn.toolRoundBudget) {
        failBatch(new Error(fillToolCopy(copy.roundLimit, { count: turn.toolRoundBudget })), controller.signal, generation);
        return;
      }
    }
    setPhase("preparing");
    setError(null);
    setToolCallInProgress(true);
    try {
      while (batch.next < batch.calls.length) {
        const step = await runCall(batch, batch.next, turn, controller.signal, generation);
        if (generation !== turnGeneration.current) return;
        controller.signal.throwIfAborted();
        if (step.kind === "pending") {
          batchRef.current = batch;
          ctrlRef.current = null;
          setToolCallInProgress(false);
          setReplyInProgress(false);
          setPendingToolCall(step.pending);
          onPauseTelemetry?.();
          setPhase("idle");
          return;
        }
        const call = batch.calls[batch.next]!;
        batch.results.push({ role: "tool", tool_call_id: call.id, name: call.function.name, content: step.content });
        batch.displayErrors ??= [];
        batch.displayErrors.push(step.displayError);
        batch.next += 1;
      }
      setToolCallInProgress(false);
      ctrlRef.current = null;
      await finishBatch(batch, turn);
    } catch (caught) {
      failBatch(caught, controller.signal, generation);
    }
  };

  const approvePendingTool = async (keep = false) => {
    const pending = pendingToolCall;
    const batch = batchRef.current;
    const turn = turnRef.current;
    if (!pending || !batch || !turn || !failedRef.current || phase !== "idle" || ctrlRef.current) return;
    const generation = turnGeneration.current;
    setPendingToolCall(null);
    setToolCallInProgress(true);
    setReplyInProgress(true);
    setError(null);
    onResumeTelemetry?.();
    setPhase("preparing");
    const controller = new AbortController();
    ctrlRef.current = controller;
    // Stop (or leaving the chat) cancels the native call too: its approval
    // prompt, the tool itself and any MCP server it started.
    const callId = crypto.randomUUID();
    const cancelCall = () => { void api.mcpCancelToolCall(callId).catch(() => undefined); };
    controller.signal.addEventListener("abort", cancelCall, { once: true });
    const rowId = batch.activityIds[batch.next];
    const startedAt = Date.now();
    if (rowId) updateActivity(generation, rowId, { status: "running", startedAt });
    try {
      let content: string;
      let displayError: string | undefined;
      try {
        if (pending.kind === "builtin") {
          try {
            const outcome = await chatToolCall(turn.threadId ?? "", pending.toolName, pending.argumentsValue, callId, true, keep, turn.id);
            if (outcome.status !== "done") throw new Error("the tool call still needs approval");
            content = outcome.content;
            markFileChanges(generation, turn, pending.toolName);
            if (rowId) finishRow(generation, rowId, startedAt, { status: "done", output: content.slice(0, ACTIVITY_OUTPUT_LIMIT), ...nativeFiles(outcome) });
          } catch (caught) {
            // Declining the system prompt is a rejection; a failure is reported to the model.
            if (isIpcErrorKind(caught, "denied") || isCancellation(caught, controller.signal)) throw caught;
            displayError = errorText(caught);
            content = `Error: ${displayError}`;
            if (rowId) finishRow(generation, rowId, startedAt, { status: "failed", error: displayError });
          }
        } else {
          const result = await api.mcpCallTool(pending.serverId, pending.toolName, pending.argumentsValue, callId);
          content = serializeMcpToolResult(result);
          if (rowId) finishRow(generation, rowId, startedAt, { status: "done", output: content.slice(0, ACTIVITY_OUTPUT_LIMIT) });
        }
      } finally {
        controller.signal.removeEventListener("abort", cancelCall);
        if (generation === turnGeneration.current) setToolCallInProgress(false);
      }
      controller.signal.throwIfAborted();
      if (generation !== turnGeneration.current) return;
      batch.results.push({ role: "tool", tool_call_id: pending.call.id, name: pending.call.function.name, content });
      batch.displayErrors ??= [];
      batch.displayErrors.push(displayError);
      batch.next += 1;
      ctrlRef.current = null;
      await runToolBatch(batch);
    } catch (caught) {
      // Declining a built-in call's system prompt rejects it; an MCP denial
      // keeps its own diagnostics as a failure.
      if (pending.kind === "builtin" && isIpcErrorKind(caught, "denied") && generation === turnGeneration.current) {
        ctrlRef.current = null;
        setToolCallInProgress(false);
        rejectBatch("builtin", rowId);
        return;
      }
      failBatch(caught, controller.signal, generation, true);
    }
  };

  /**
   * Ends the turn. A reply whose tools already did something keeps its rows,
   * and so does one declined to steer: the next message's instruction refers to
   * the call, so the model must still see what it asked for and that it was declined.
   */
  const rejectBatch = (kind: "builtin" | "mcp", rowId?: string, keepRecord = false) => {
    batchRef.current = null;
    checkpointRef.current = null;
    setToolCheckpoint(null);
    releaseActivity();
    turnRef.current = null;
    setPendingToolCall(null);
    setReplyInProgress(false);
    failedRef.current = null;
    const finishedAt = Date.now();
    setMsgs((current) => {
      const last = current.at(-1);
      if (last?.role !== "assistant") return current;
      const acted = keepRecord || last.tools?.some((row) => row.id !== rowId && (row.status === "done" || row.status === "failed"));
      if (!acted) return current.slice(0, -1);
      const tools = last.tools?.map((row) => row.id === rowId || row.status === "waiting" || row.status === "running" ? { ...row, status: "rejected" as const } : row);
      const { retry: _retry, ...rest } = last;
      return [...current.slice(0, -1), { ...rest, finishReason: undefined, createdAt: finishedAt, tools }];
    });
    setError(keepRecord ? null : (kind === "builtin" ? copy.rejected : translate(locale, "chat.mcpCallRejected")));
    setPhase("idle");
  };

  /** `keepRecord` keeps the declined call in the conversation for a message that steers past it. */
  const rejectPendingTool = (keepRecord = false) => {
    const batch = batchRef.current;
    rejectBatch(pendingToolCall?.kind === "builtin" ? "builtin" : "mcp", batch ? batch.activityIds[batch.next] : undefined, keepRecord);
  };

  /** Continues past a paused checkpoint while keeping full accumulated tool context. */
  const continueToolCheckpoint = async () => {
    const paused = checkpointRef.current;
    const turn = turnRef.current;
    if (!paused || !turn || phase !== "idle" || ctrlRef.current) return;
    const generation = turnGeneration.current;
    checkpointRef.current = null;
    setToolCheckpoint(null);
    onResumeTelemetry?.();
    setError(null);
    turn.toolsDisabledForWrapup = false;
    turn.wrapupError = undefined;
    turn.loopState = createToolLoopState();
    if (turn.toolRoundLimit > 0 && (paused.checkpoint.reason === "round_limit" || turn.toolRounds >= turn.toolRoundBudget)) {
      turn.toolRoundBudget = turn.toolRounds + turn.toolRoundLimit;
    }
    let fitted: api.ChatMessage[];
    try {
      fitted = fitFollowupToBudget(paused.followup, paused.protectFrom, turn.tools, paused.limit, paused.scale, paused.skillName, paused.calls);
    } catch (caught) {
      failBatch(caught, new AbortController().signal, generation);
      return;
    }
    await sendFollowup(fitted);
  };

  /** Asks the model to summarize progress without tools and finish cleanly. */
  const wrapUpToolCheckpoint = async () => {
    const paused = checkpointRef.current;
    const turn = turnRef.current;
    if (!paused || !turn || phase !== "idle" || ctrlRef.current) return;
    const generation = turnGeneration.current;
    checkpointRef.current = null;
    setToolCheckpoint(null);
    onResumeTelemetry?.();
    setError(null);
    turn.toolsDisabledForWrapup = true;
    turn.wrapupError = paused.checkpoint.detail || fillToolCopy(copy.roundLimit, { count: paused.checkpoint.roundsCompleted });
    const followup = paused.followup.slice();
    const note = paused.checkpoint.reason === "loop_detected"
      ? `[Tool execution paused because a repeated tool loop was detected (${paused.checkpoint.loopKind ?? "loop"}). Do not call more tools; explain what blocked progress or answer using what you already gathered.]`
      : `[Tool execution paused after ${paused.checkpoint.roundsCompleted} rounds and the user asked to wrap up. Do not call more tools; provide your final answer or summarize your progress so far.]`;
    appendToolNote(followup, note);
    let fitted: api.ChatMessage[];
    try {
      fitted = fitFollowupToBudget(followup, paused.protectFrom, [], paused.limit, paused.scale, paused.skillName, paused.calls);
    } catch (caught) {
      failBatch(caught, new AbortController().signal, generation);
      return;
    }
    await sendFollowup(fitted);
  };

  /** Ends a paused checkpoint cleanly without treating it as a failure. */
  const dismissToolCheckpoint = () => {
    if (!checkpointRef.current && !toolCheckpoint) return;
    checkpointRef.current = null;
    setToolCheckpoint(null);
    batchRef.current = null;
    turnRef.current = null;
    failedRef.current = null;
    const finishedAt = Date.now();
    setMsgs((current) => {
      const last = current.at(-1);
      if (last?.role !== "assistant") return current;
      const { retry: _retry, ...rest } = last;
      return [...current.slice(0, -1), { ...rest, finishReason: undefined, interrupted: true, createdAt: finishedAt }];
    });
    setReplyInProgress(false);
    setPhase("idle");
    releaseActivity();
  };

  return {
    pendingToolCall, setPendingToolCall,
    toolCheckpoint, setToolCheckpoint, checkpointRef,
    toolCallInProgress, setToolCallInProgress, batchRef,
    runToolBatch, approvePendingTool, rejectPendingTool,
    continueToolCheckpoint, wrapUpToolCheckpoint, dismissToolCheckpoint,
  };
}
