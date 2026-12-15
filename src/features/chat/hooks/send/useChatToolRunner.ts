import { useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import * as api from "@/shared/api/index";
import { chatToolCall, chatWebCall, type ChatToolOutcome } from "@/shared/api/chatTools";
import { isIpcErrorKind } from "@/shared/api/ipcError";
import type { ChatHistoryMessage, ChatToolActivity } from "@/shared/api/types/conversations";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import { translate } from "@/shared/i18n/i18nUnified";
import { chatPersonalizationText } from "../../copy/chatPersonalizationCopy";
import { estimateChatTokens } from "../../lib/chatUtils";
import { answerSkillToolCall, SKILL_TOOL_NAME } from "../../lib/context/chatPersonalization";
import { isFileTool, isWebTool, summarizeToolCall } from "../../lib/context/builtinTools";
import { chatToolCopy, fillToolCopy } from "../../copy/chatToolCopy";
import type { ChatTurnSnapshot } from "../../lib/send/chatSendOptions";
import { resolveDetectedToolCall } from "../../lib/send/chatSendHelpers";
import type { ChatPhase, FailedRequest, PendingToolCall, ToolBatch } from "../../lib/send/chatSendTypes";
import { serializeMcpToolResult } from "../../lib/send/mcpToolResult";

/** A model that keeps calling tools is stopped after this many rounds in one reply. */
export const MAX_TOOL_ROUNDS = 25;
/** The start of a result kept on its activity row. */
const ACTIVITY_OUTPUT_LIMIT = 8 * 1024;

type Step =
  | { kind: "result"; content: string }
  | { kind: "pending"; pending: PendingToolCall };

type NativeResult = { content: string; patch: Partial<ChatToolActivity> } | { pending: PendingToolCall };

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
export function useChatToolRunner({ phase, ctrlRef, turnGeneration, failedRef, turnRef, releaseActivity, setAborting, setReplyInProgress, setPhase, setMsgs, setError, setContextWarning, sendFollowup, locale }: {
  phase: ChatPhase;
  ctrlRef: MutableRefObject<AbortController | null>;
  turnGeneration: MutableRefObject<number>;
  failedRef: MutableRefObject<FailedRequest | null>;
  turnRef: MutableRefObject<ChatTurnSnapshot | null>;
  releaseActivity: () => void;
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
  const [toolCallInProgress, setToolCallInProgress] = useState(false);
  /** The batch a pending approval belongs to. */
  const batchRef = useRef<ToolBatch | null>(null);
  const copy = chatToolCopy[locale];

  const updateActivity = (generation: number, id: string, patch: Partial<ChatToolActivity>) => {
    setMsgs((current) => {
      if (generation !== turnGeneration.current) return current;
      const last = current.at(-1);
      if (last?.role !== "assistant" || !last.tools?.some((row) => row.id === id)) return current;
      return [...current.slice(0, -1), { ...last, tools: last.tools.map((row) => row.id === id ? { ...row, ...patch } : row) }];
    });
  };

  const addActivity = (generation: number, row: ChatToolActivity) => {
    setMsgs((current) => {
      if (generation !== turnGeneration.current) return current;
      const last = current.at(-1);
      if (last?.role !== "assistant") return current;
      // The text written before the calls moves onto their first row, so it
      // stays in place when the continued reply replaces the content.
      const content = row.note && last.content.trim() === row.note ? "" : last.content;
      return [...current.slice(0, -1), { ...last, content, tools: [...(last.tools ?? []), row] }];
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
  ): Promise<Step> => {
    const startedAt = Date.now();
    const id = beginRow(batch, index, turn, generation);
    const argumentsValue = parseArguments(batch.calls[index]!);
    if (!argumentsValue) {
      finishRow(generation, id, startedAt, { status: "failed", error: "invalid JSON arguments" });
      return { kind: "result", content: "Error: the arguments were not a valid JSON object. Call the tool again with valid JSON." };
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
      finishRow(generation, id, startedAt, { status: "failed", error: errorText(caught) });
      return { kind: "result", content: `Error: ${errorText(caught)}` };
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
        const outcome = await chatToolCall(turn.threadId, name, argumentsValue, callId, false);
        if (outcome.status === "approval_required") {
          return { pending: { kind: "builtin", toolName: name, call, argumentsValue, request: outcome.request } };
        }
        return { content: outcome.content, patch: nativeFiles(outcome) };
      });
    }
    if (source === "web") {
      // Web search runs without asking once the user turned it on.
      return runNative(batch, index, turn, signal, generation, async (argumentsValue, callId) => {
        const outcome = await chatWebCall(name, argumentsValue, callId);
        return { content: outcome.content, patch: outcome.links.length ? { links: outcome.links } : {} };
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
    setMsgs((current) => {
      if (generation !== turnGeneration.current) return current;
      const last = current.at(-1);
      if (last?.role !== "assistant") return current;
      const tools = last.tools?.map((row) => row.status === "running" || row.status === "waiting" ? { ...row, status: toolRound === "cancelled" ? "cancelled" as const : "failed" as const } : row);
      return [...current.slice(0, -1), { ...last, toolRound, ...(tools ? { tools } : {}) }];
    });
    if (!cancelled) setError(wrap ? translate(locale, "chat.mcpCallFailed", { error: errorText(caught) }) : errorText(caught));
  };

  /** Sends the calls and their results back so the model can continue. */
  const finishBatch = async (batch: ToolBatch, turn: ChatTurnSnapshot) => {
    const followup: api.ChatMessage[] = [
      ...batch.history,
      { role: "assistant", content: "", tool_calls: batch.calls },
      ...batch.results,
    ];
    const followupTokens = estimateChatTokens(followup);
    if (!batch.runtimeContext && followupTokens > batch.maxContextTokens) {
      const skill = batch.calls.length === 1 && batch.calls[0]!.function.name === SKILL_TOOL_NAME;
      throw new Error(skill
        ? chatPersonalizationText(locale, "skillTooLarge", { name: batch.skillName ?? SKILL_TOOL_NAME, tokens: followupTokens, budget: batch.maxContextTokens })
        : fillToolCopy(copy.resultTooLarge, { tokens: followupTokens, budget: batch.maxContextTokens }));
    }
    turn.toolRounds += 1;
    if (turn.toolRounds > MAX_TOOL_ROUNDS) throw new Error(fillToolCopy(copy.roundLimit, { count: MAX_TOOL_ROUNDS }));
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
          setPhase("idle");
          return;
        }
        const call = batch.calls[batch.next]!;
        batch.results.push({ role: "tool", tool_call_id: call.id, name: call.function.name, content: step.content });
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
      try {
        if (pending.kind === "builtin") {
          try {
            const outcome = await chatToolCall(turn.threadId ?? "", pending.toolName, pending.argumentsValue, callId, true, keep);
            if (outcome.status !== "done") throw new Error("the tool call still needs approval");
            content = outcome.content;
            if (rowId) finishRow(generation, rowId, startedAt, { status: "done", output: content.slice(0, ACTIVITY_OUTPUT_LIMIT), ...nativeFiles(outcome) });
          } catch (caught) {
            // Declining the system prompt is a rejection; a failure is reported to the model.
            if (isIpcErrorKind(caught, "denied") || isCancellation(caught, controller.signal)) throw caught;
            content = `Error: ${errorText(caught)}`;
            if (rowId) finishRow(generation, rowId, startedAt, { status: "failed", error: errorText(caught) });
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

  /** Ends the turn. A reply whose tools already did something keeps its rows. */
  const rejectBatch = (kind: "builtin" | "mcp", rowId?: string) => {
    batchRef.current = null;
    releaseActivity();
    turnRef.current = null;
    setPendingToolCall(null);
    setReplyInProgress(false);
    failedRef.current = null;
    setMsgs((current) => {
      const last = current.at(-1);
      if (last?.role !== "assistant") return current;
      const acted = last.tools?.some((row) => row.id !== rowId && (row.status === "done" || row.status === "failed"));
      if (!acted) return current.slice(0, -1);
      const tools = last.tools?.map((row) => row.id === rowId || row.status === "waiting" || row.status === "running" ? { ...row, status: "rejected" as const } : row);
      const { retry: _retry, ...rest } = last;
      return [...current.slice(0, -1), { ...rest, finishReason: undefined, tools }];
    });
    setError(kind === "builtin" ? copy.rejected : translate(locale, "chat.mcpCallRejected"));
    setPhase("idle");
  };

  const rejectPendingTool = () => {
    const batch = batchRef.current;
    rejectBatch(pendingToolCall?.kind === "builtin" ? "builtin" : "mcp", batch ? batch.activityIds[batch.next] : undefined);
  };

  return { pendingToolCall, setPendingToolCall, toolCallInProgress, setToolCallInProgress, batchRef, runToolBatch, approvePendingTool, rejectPendingTool };
}
