import { useEffect, useRef, useState } from "react";
import * as api from "@/shared/api/index";
import { isIpcErrorKind } from "@/shared/api/ipcError";
import { CHAT_WORKSPACE_CLEAR_EVENT, isChatWorkspaceClearing } from "../../lib/history/chatHistory";
import { chatRetrySnapshot } from "../../lib/send/chatRetrySnapshot";
import type { ChatHistoryMessage, ChatWorkspaceClearDetail } from "@/shared/api/types/conversations";
import { retryTools } from "../../lib/send/chatRetryTools";
import { appliedProfile, requestProfileFromApplication } from "@/shared/config/profiles/profileEditor";
import { canContinueChatResponse, type FailedRequest, type QueuedChatMessage, type ToolBatch } from "../../lib/send/chatSendTypes";
import { combineResponseMetrics, type ResponseMetrics } from "@/shared/lib/metrics";
import { createStreamDeltaHandler, resolveDetectedToolCall, sameDocuments, sameImages } from "../../lib/send/chatSendHelpers";
import { registerSessionActivityCancel, setSessionActivity, trackSessionActivityRelease } from "@/shared/state/sessionActivity";
import { notifyCompletion } from "@/shared/lib/notifications";
import { translate } from "@/shared/i18n/i18nUnified";
import { hasPersonalization } from "../../lib/context/chatPersonalization";
import { fileToolDefinitions, webToolDefinitions } from "../../lib/context/builtinTools";
import { canPrepareAttachment } from '../../lib/composer/mediaPreprocessing';
import { toolSource, useChatToolRunner } from "./useChatToolRunner";
import { useChatStreamingDraft } from "./useChatStreamingDraft";
import { createHistoryConversionCache, type HistoryConversionCache } from "../../lib/history/chatHistoryConversion";
import { buildTurnRequest, prepareTurnMedia, prepareTurnSkills, retrieveTurnDocuments, summarizeTurnHistory, withContextSummary } from "../../lib/send/chatTurnPreparation";
import { buildCompactionRequest, latestToolRound, pruneToolResults, summarizedHistory } from "../../lib/send/chatCompaction";
import { contextOverflow, learnContextLimit, resolveContextLimit, SUMMARY_THRESHOLD, type ContextTarget } from "../../lib/context/contextLimit";
import { previousPromptCount, requestScale, silentCutSize, withoutContextCount } from "../../lib/context/contextUsage";
import { estimateRequestTokens } from "../../lib/chatUtils";
import { chatComposerPaletteCopy } from "../../copy/chatComposerPaletteCopy";
import { chatContextCopy, fillContextCopy } from "../../copy/chatContextCopy";
import type { ChatTurnSnapshot, UseChatSendOptions } from "../../lib/send/chatSendOptions";
import { createToolLoopState } from "../../lib/send/toolLoopGuard";
import { DEFAULT_CHAT_TOOL_ROUND_LIMIT } from "@/shared/config/preferences";
import { useChatRetryState } from "./useChatRetryState";

export type { PausedToolCheckpoint, PendingToolCall } from "../../lib/send/chatSendTypes";

type Msg = ChatHistoryMessage;

function withoutRetry(message: Msg): Msg {
  const next = { ...message };
  delete next.retry;
  return next;
}

function reportRequestStart(params: {
  requestId: string;
  sessionId: string;
  source: "chat" | "compact";
  endpoint: string;
  model?: string;
  phase: api.ServerRequestPhase;
}): void {
  try {
    const isNative = api.isNativeRuntimeAvailable;
    const fn = api.telemetryRequestStart;
    if (typeof fn !== "function") return;
    if (typeof isNative === "function" && !isNative()) return;
    void fn(params).catch(() => undefined);
  } catch {
    // Partial Vitest module mocks of shared/api throw on unmocked export lookups.
  }
}

function reportRequestUpdate(params: {
  requestId: string;
  phase?: api.ServerRequestPhase;
  promptTokensProcessed?: number;
  promptTokensTotal?: number;
  promptTokensCached?: number;
  decodedTokens?: number;
  liveTps?: number;
}): void {
  try {
    const isNative = api.isNativeRuntimeAvailable;
    const fn = api.telemetryRequestUpdate;
    if (typeof fn !== "function") return;
    if (typeof isNative === "function" && !isNative()) return;
    void fn(params).catch(() => undefined);
  } catch {
    // Partial Vitest module mocks of shared/api throw on unmocked export lookups.
  }
}

function reportRequestEnd(requestId: string): void {
  try {
    const isNative = api.isNativeRuntimeAvailable;
    const fn = api.telemetryRequestEnd;
    if (typeof fn !== "function") return;
    if (typeof isNative === "function" && !isNative()) return;
    void fn(requestId).catch(() => undefined);
  } catch {
    // Partial Vitest module mocks of shared/api throw on unmocked export lookups.
  }
}

function reportChatTelemetry(
  sessionId: string,
  phase: "live" | "complete",
  metrics: ResponseMetrics | undefined,
  observation?: api.InferenceObservation,
): void {
  if (!metrics) return;
  if (phase === "live" && metrics.pp.tokensPerSecond === undefined && metrics.tg.tokensPerSecond === undefined) {
    return;
  }
  try {
    const isNative = api.isNativeRuntimeAvailable;
    const recordInference = api.telemetryRecordInference;
    if (typeof recordInference !== "function") return;
    if (typeof isNative === "function" && !isNative()) return;
    const report: api.InferenceReport = {
      sessionId,
      source: "chat",
      phase,
      ...(metrics.pp.tokensPerSecond !== undefined ? { promptTps: metrics.pp.tokensPerSecond } : {}),
      ...(metrics.tg.tokensPerSecond !== undefined ? { decodeTps: metrics.tg.tokensPerSecond } : {}),
      ...(metrics.pp.tokens !== undefined ? { promptTokens: metrics.pp.tokens } : {}),
      ...(metrics.tg.tokens !== undefined ? { decodeTokens: metrics.tg.tokens } : {}),
      ...(metrics.firstTokenMs !== undefined ? { ttftMs: metrics.firstTokenMs } : {}),
      ...(metrics.contextTokens !== undefined ? { contextTokens: metrics.contextTokens } : {}),
    };
    void (observation ? recordInference(report, observation) : recordInference(report)).catch(() => undefined);
  } catch {
    // Partial Vitest module mocks of shared/api throw on unmocked export lookups.
  }
}

// Streaming updates publish to the draft store, subscribed to by the in-flight
// bubble alone. The draft flushes into `msgs` once per stream (completion, tool
// call, or error), with pending animation frames cancelled at each transition.
export function useChatSend({
  store, effectiveConfig, modelProfile, engine, engineInstance, embeddingTarget, mediaPreprocessing, sessionId = "default", preferences, webTools: webToolsOn = false, webSearch: webSearchOn = false, fileTools: fileToolsOn = false, baseUrl, apiKey, model, activeThread, msgs, setMsgs,
  input, setInput, attachments, documents, setAttachments, setDocuments,
  mcpEntryByFunctionName, mcpDefinitions, atBottomRef, phase, setPhase,
  selectedSkillIds = [], onSkillsAccepted, onQueuedNotSent, onTurnCompleted, locale = "en",
}: UseChatSendOptions) {
  const onTurnCompletedRef = useRef(onTurnCompleted);
  onTurnCompletedRef.current = onTurnCompleted;
  const [error, setError] = useState<string | null>(null);
  // The text shown for a call the user rejected. While `error` still holds it,
  // the turn ended by the user's choice and not by a failure.
  const [rejectionNotice, setRejectionNotice] = useState<string | null>(null);
  const errorIsRejection = error !== null && error === rejectionNotice;
  const [contextWarning, setContextWarning] = useState<string | null>(null);
  const [personalizationWarnings, setPersonalizationWarnings] = useState<string[]>([]);
  const [contextSources, setContextSources] = useState<string[]>([]);
  const [aborting, setAborting] = useState(false);
  const [replyInProgress, setReplyInProgress] = useState(false);
  const { streamingDraftStore, setStreamingDraft, renderFrameRef, streamRef, metricsRef, metricRoundsRef,
    cancelScheduledRender, snapshotMetrics, snapshotMessageMetrics, scheduleAssistantRender,
    startPrefillTick, stopPrefillTick } = useChatStreamingDraft();
  const reportCompletedChatTelemetry = (sessionId: string, metrics: ResponseMetrics | undefined) => {
    const { firstTokenAt, lastTokenAt } = metricsRef.current;
    const { assistant, reasoning } = streamRef.current;
    const encoder = new TextEncoder();
    reportChatTelemetry(sessionId, "complete", metrics, {
      requestMs: metrics?.requestMs,
      outputSpanMs: firstTokenAt !== undefined && lastTokenAt !== undefined ? lastTokenAt - firstTokenAt : undefined,
      outputBytes: encoder.encode(assistant).byteLength + encoder.encode(reasoning).byteLength,
    });
  };
  const ctrlRef = useRef<AbortController | null>(null);
  const turnGeneration = useRef(0);
  const { failedRef, lastMessage, supersededRef, saved, retryToolMatch, retryToolsMissing, canRetry, retryUnavailable } = useChatRetryState(msgs, mcpDefinitions, mcpEntryByFunctionName);
  const historyConversionCacheRef = useRef<HistoryConversionCache | null>(null);
  if (historyConversionCacheRef.current === null) historyConversionCacheRef.current = createHistoryConversionCache();
  const turnRef = useRef<ChatTurnSnapshot | null>(null);
  const activityRef = useRef<{ sessionId: string; requestId: string; started: boolean; telemetryPaused?: boolean; unregister?: () => void } | null>(null);
  const endNativeActivity = (id: string) => {
    trackSessionActivityRelease(id, api.serverActivity("end", id).catch(() => undefined));
  };
  const releaseActivity = () => {
    const activity = activityRef.current;
    activityRef.current = null;
    if (!activity) return;
    activity.unregister?.();
    setSessionActivity(activity.sessionId, false);
    reportRequestEnd(activity.requestId);
    if (activity.started) endNativeActivity(activity.sessionId);
  };
  const pauseTelemetryRequest = () => {
    const activity = activityRef.current;
    if (!activity) return;
    reportRequestEnd(activity.requestId);
    activity.telemetryPaused = true;
  };
  const resumeTelemetryRequest = () => {
    const activity = activityRef.current;
    const turn = turnRef.current;
    if (!activity || !activity.telemetryPaused || !turn) return;
    const requestId = crypto.randomUUID();
    activity.requestId = requestId;
    activity.telemetryPaused = false;
    reportRequestStart({
      requestId,
      sessionId: activity.sessionId,
      source: "chat",
      endpoint: "chat",
      model: turn.model,
      phase: "tool",
    });
  };

  const {
    pendingToolCall, setPendingToolCall,
    toolCheckpoint, setToolCheckpoint, checkpointRef,
    toolCallInProgress, setToolCallInProgress, batchRef,
    runToolBatch, approvePendingTool, rejectPendingTool,
    continueToolCheckpoint, wrapUpToolCheckpoint, dismissToolCheckpoint,
  } = useChatToolRunner({
    phase, ctrlRef, turnGeneration, failedRef, turnRef,
    releaseActivity,
    onPauseTelemetry: pauseTelemetryRequest,
    onResumeTelemetry: resumeTelemetryRequest,
    setAborting, setReplyInProgress, setPhase, setMsgs, setError, setRejectionNotice, setContextWarning, locale,
    sendFollowup: history => send(false, history),
  });
  const cancelActiveTurnRef = useRef<() => void>(() => {});
  cancelActiveTurnRef.current = () => {
    if (ctrlRef.current) {
      setAborting(true);
      ctrlRef.current.abort();
      return;
    }
    if (!activityRef.current) return;
    setPendingToolCall(null);
    setToolCheckpoint(null);
    checkpointRef.current = null;
    batchRef.current = null;
    turnRef.current = null;
    failedRef.current = null;
    const cancelledAt = Date.now();
    setMsgs((current) => {
      const last = current[current.length - 1];
      if (last?.role !== "assistant") return current;
      // A call that only waited for approval did nothing, so a reply with
      // nothing else to show goes.
      const acted = last.tools?.some((row) => row.status === "done" || row.status === "failed" || !!row.note || !!row.reasoning);
      if (!last.content && !last.reasoning && !acted) return current.slice(0, -1);
      const next = current.slice();
      const tools = last.tools?.map((row) => row.status === "waiting" || row.status === "running" ? { ...row, status: "cancelled" as const } : row);
      next[next.length - 1] = { ...last, interrupted: true, createdAt: cancelledAt, ...(tools ? { tools } : {}) };
      return next;
    });
    setReplyInProgress(false);
    setPhase("idle");
    releaseActivity();
  };
  // MCP follow-up sends carry no documents of their own, so this tracks whether the
  // turn's original message hit the search limit and keeps that warning visible
  // across follow-up rounds until a new user message (or thread switch) resets it.

  useEffect(() => {
    const releaseOnTearDown = () => {
      turnGeneration.current += 1;
      ctrlRef.current?.abort();
      cancelScheduledRender();
      const activity = activityRef.current;
      activityRef.current = null;
      if (activity) {
        activity.unregister?.();
        setSessionActivity(activity.sessionId, false);
        reportRequestEnd(activity.requestId);
        if (activity.started) endNativeActivity(activity.sessionId);
      }
    };
    window.addEventListener("pagehide", releaseOnTearDown);
    window.addEventListener("beforeunload", releaseOnTearDown);
    return () => {
      window.removeEventListener("pagehide", releaseOnTearDown);
      window.removeEventListener("beforeunload", releaseOnTearDown);
      releaseOnTearDown();
    };
  }, [cancelScheduledRender]);


  const resetChatState = () => {
    cancelScheduledRender();
    setStreamingDraft(null);
    setToolCheckpoint(null);
    checkpointRef.current = null;
    setToolCallInProgress(false);
    setReplyInProgress(false);
    failedRef.current = null;
    supersededRef.current = null;
    setError(null);
    setContextWarning(null);
    setPersonalizationWarnings([]);
    setContextSources([]);
  };

  useEffect(() => {
    historyConversionCacheRef.current = createHistoryConversionCache();
  }, [activeThread?.id, sessionId]);

  useEffect(() => {
    const onClear = (event: Event) => {
      if ((event as CustomEvent<ChatWorkspaceClearDetail>).detail.state !== "clearing") return;
      // Delete invalidates the whole turn, including approval and late async
      // completions. Ordinary Stop still preserves its partial answer.
      turnGeneration.current += 1;
      ctrlRef.current?.abort();
      ctrlRef.current = null;
      cancelScheduledRender();
      renderFrameRef.current = null;
      const activity = activityRef.current;
      activityRef.current = null;
      if (activity) {
        activity.unregister?.();
        setSessionActivity(activity.sessionId, false);
        reportRequestEnd(activity.requestId);
        if (activity.started) endNativeActivity(activity.sessionId);
      }
      turnRef.current = null;
      historyConversionCacheRef.current = createHistoryConversionCache();
      failedRef.current = null;
      supersededRef.current = null;
      streamRef.current = { assistant: "", reasoning: "", toolCalls: [] };
      metricsRef.current = { preparationStartedAt: 0 };
      metricRoundsRef.current = [];
      setPendingToolCall(null);
      setToolCheckpoint(null);
      checkpointRef.current = null;
      batchRef.current = null;
      setToolCallInProgress(false);
      setReplyInProgress(false);
      setStreamingDraft(null);
      setAborting(false);
      setError(null);
      setContextWarning(null);
      setPersonalizationWarnings([]);
      setContextSources([]);
      setPhase("idle");
    };
    window.addEventListener(CHAT_WORKSPACE_CLEAR_EVENT, onClear);
    return () => window.removeEventListener(CHAT_WORKSPACE_CLEAR_EVENT, onClear);
  }, [batchRef, cancelScheduledRender, checkpointRef, failedRef, metricRoundsRef, metricsRef, renderFrameRef, setPendingToolCall, setPhase, setStreamingDraft, setToolCallInProgress, setToolCheckpoint, streamRef, supersededRef]);

  const executeSend = async ({
    retry = false,
    historyOverride,
    canSend = true,
    regenerate = false,
    textOverride,
    queued,
  }: {
    retry?: boolean;
    historyOverride?: api.ChatMessage[];
    canSend?: boolean;
    regenerate?: boolean;
    textOverride?: string;
    /** A message already taken out of the composer; the composer is left alone. */
    queued?: QueuedChatMessage;
  }) => {
    if (isChatWorkspaceClearing() || ctrlRef.current || (!historyOverride && (!baseUrl || pendingToolCall || toolCheckpoint))) {
      if (historyOverride && !ctrlRef.current) {
        releaseActivity();
        turnRef.current = null;
      }
      if (queued) onQueuedNotSent?.(queued);
      return;
    }
    const generation = turnGeneration.current;
    const isCurrent = () => generation === turnGeneration.current;
    const toolFollowup = !!historyOverride;
    const retryToolsReady = retry && !toolFollowup ? retryToolMatch : null;
    // Nothing is consumed: the unfinished reply and its snapshot stay for when the tools are back.
    if (retryToolsReady?.kind === "missing") return;
    const regeneratingUser = regenerate && msgs.length >= 2 && msgs[msgs.length - 1]?.role === "assistant" && msgs[msgs.length - 2]?.role === "user"
      ? msgs[msgs.length - 2]!
      : null;
    if (regenerate && !regeneratingUser) return;
    // An edited message replaces the original and what followed it, but only
    // when its request is issued; until then the conversation stays whole.
    const replaces = queued?.replaces;
    const replaceFrom = replaces && replaces.total === msgs.length && msgs[replaces.index]?.role === "user" ? replaces.index : undefined;
    const restored = retry && !failedRef.current && saved?.kind === "ready" ? saved.snapshot : null;
    const failed: FailedRequest | null = failedRef.current ?? (restored && structuredClone({
      text: restored.text, images: restored.images, documents: restored.documents, history: restored.history, personalization: null, tools: restored.tools,
    }));
    const priorToolCount = retry && !toolFollowup && failed?.history
      ? failed.history.filter((item) => item.role === "tool").length
      : 0;
    const priorRoundCount = retry && !toolFollowup && failed?.history
      ? failed.history.filter((item) => item.role === "assistant" && !!item.tool_calls?.length).length
      : 0;
    const text = toolFollowup
      ? ""
      : queued
        ? queued.text.trim()
        : textOverride !== undefined
        ? textOverride.trim()
        : regenerate && regeneratingUser
          ? regeneratingUser.content.trim()
          : (retry ? failed?.text ?? "" : input).trim();
    let images = toolFollowup
      ? []
      : queued
        ? queued.images
        : textOverride !== undefined
        ? []
        : regenerate && regeneratingUser
          ? (regeneratingUser.images ?? [])
          : (retry ? failed?.images ?? [] : attachments);
    if (!toolFollowup && engine && images.some(image => !canPrepareAttachment(image, engine.modalities, mediaPreprocessing ?? { videoFrames: false }))) {
      setError(translate(locale, "chat.unsupportedAttachment"));
      if (queued) onQueuedNotSent?.(queued);
      return;
    }
    const pendingDocuments = toolFollowup
      ? []
      : queued
        ? queued.documents
        : textOverride !== undefined
        ? []
        : regenerate && regeneratingUser
          ? (regeneratingUser.documents ?? [])
          : (retry ? failed?.documents ?? [] : documents);
    if (!toolFollowup && !text && images.length === 0 && pendingDocuments.length === 0) return;
    if (!toolFollowup && !canSend && !retry) return;
    if (!toolFollowup) {
      // A new message supersedes an earlier failure; if it fails during preparation, Retry must not resend the old one.
      if (!retry) failedRef.current = null;
      // The same goes for a snapshot saved with an earlier unfinished reply, in
      // this session only: until the new request is issued nothing replaces it,
      // so the saved copy stays for a later restart or conversation switch.
      if (!retry) supersededRef.current = lastMessage ?? null;
      const config = structuredClone(effectiveConfig ?? store.cfg);
      const profile = modelProfile !== undefined ? modelProfile : config ? requestProfileFromApplication(appliedProfile(config, sessionId)) : null;
      // The file tools run natively in the folder the conversation started in.
      const fileTools = fileToolsOn && !!activeThread?.id && api.isNativeRuntimeAvailable();
      const webTools = webToolsOn && api.isNativeRuntimeAvailable();
      const webSearch = webTools && webSearchOn;
      const offered = retryToolsReady?.kind === "ready" ? retryToolsReady.tools : mcpDefinitions;
      const configuredLimit = preferences?.chat.toolRoundLimit ?? DEFAULT_CHAT_TOOL_ROUND_LIMIT;
      turnRef.current = {
        id: crypto.randomUUID(),
        config,
        engine: engine ? structuredClone(engine) : undefined,
        engineInstance,
        mediaPreprocessing: mediaPreprocessing ? structuredClone(mediaPreprocessing) : undefined,
        embeddingTarget: embeddingTarget ? structuredClone(embeddingTarget) : undefined,
        baseUrl: baseUrl!, apiKey, model, sessionId,
        systemPrompt: activeThread?.systemPrompt.trim() || profile?.system_prompt.trim() || (activeThread?.useDefaultSystemPrompt === false ? "" : "You are a helpful assistant."),
        mediaBeforeText: activeThread?.mediaBeforeText === true,
        tools: [...structuredClone(offered), ...(fileTools ? fileToolDefinitions() : []), ...(webTools ? webToolDefinitions(webSearch) : [])],
        toolEntries: new Map(retryToolsReady?.kind === "ready" ? retryToolsReady.entries : mcpEntryByFunctionName),
        personalization: null,
        threadId: activeThread?.id,
        fileTools,
        webTools,
        webSearch,
        toolRounds: priorRoundCount,
        toolRoundLimit: configuredLimit,
        toolRoundBudget: configuredLimit > 0 ? priorRoundCount + configuredLimit : 0,
        loopState: createToolLoopState(),
      };
    }
    const turn = turnRef.current;
    if (!turn) {
      if (toolFollowup) releaseActivity();
      return;
    }

    const controller = new AbortController();
    ctrlRef.current = controller;
    // Preparation can await server wake-up and document embeddings. Lock the
    // composer immediately and let Stop cancel before generation starts.
    setPhase("preparing");
    setError(null);
    streamRef.current = { assistant: "", reasoning: "", toolCalls: [] };
    cancelScheduledRender();
    setStreamingDraft(null);
    metricsRef.current = { preparationStartedAt: performance.now() };
    // A tool follow-up (or a retry after completed tool rounds) continues the same reply.
    if (!toolFollowup) {
      if (priorRoundCount > 0 && lastMessage?.role === "assistant") {
        const priorRequests = lastMessage.metrics?.requests?.slice(0, priorRoundCount);
        metricRoundsRef.current = priorRequests?.length
          ? priorRequests
          : priorRoundCount === 1 && lastMessage.metrics && !lastMessage.metrics.requests
            ? [lastMessage.metrics]
            : [];
      } else {
        metricRoundsRef.current = [];
      }
    }
    let awaitingTool = false;
    let assistantAppended = false;
    let replacedReply: Msg | undefined;
    let toolBatch: ToolBatch | null = null;
    const skillIds = queued ? queued.skillIds.slice() : textOverride !== undefined || regenerate ? [] : selectedSkillIds.slice();
    // The composer stays editable during preparation. Clear only what this send
    // took from it, never a next message typed in the meantime.
    const sentInput = input;
    const sentAttachments = attachments;
    const sentDocuments = documents;
    const contextCopy = chatContextCopy[locale];
    try {
      if (!activityRef.current) {
        const requestId = crypto.randomUUID();
        const activity: { sessionId: string; requestId: string; started: boolean; unregister?: () => void } = { sessionId: turn.sessionId, requestId, started: false };
        activityRef.current = activity;
        setSessionActivity(turn.sessionId, true);
        reportRequestStart({
          requestId,
          sessionId: turn.sessionId,
          source: "chat",
          endpoint: "chat",
          model: turn.model,
          phase: "preparing",
        });
        activity.unregister = registerSessionActivityCancel(turn.sessionId, () => cancelActiveTurnRef.current());
        await api.serverActivity("start", turn.sessionId);
        activity.started = true;
        // An unmount can release the frontend lock while native wake-up is pending.
        if (activityRef.current !== activity) {
          activity.unregister?.();
          reportRequestEnd(requestId);
          endNativeActivity(turn.sessionId);
        }
      }
      controller.signal.throwIfAborted();

      const contextTarget: ContextTarget = {
        baseUrl: turn.baseUrl, apiKey: turn.apiKey, model: turn.model, config: turn.config, engine: turn.engine, instance: turn.engineInstance,
      };
      // Read before every new message, once the engine is awake: a restarted
      // engine may run with another size. Tool follow-ups keep their reply's.
      if (!toolFollowup || !turn.contextLimit) turn.contextLimit = await resolveContextLimit(contextTarget, controller.signal);
      if (!toolFollowup) {
        images = await prepareTurnMedia(turn, images, controller.signal);
        await prepareTurnSkills(turn, skillIds, retry, failed, controller.signal, locale, activeThread?.autoSkills ?? (preferences?.personalization.autoSkills === true));
      }
      const { documentContext, retrievalSources, retrievalCitations } = await retrieveTurnDocuments(turn, pendingDocuments, text, controller.signal);
      controller.signal.throwIfAborted();
      setContextSources(retrievalSources);
      const historySourceMsgs = regenerate ? msgs.slice(0, -2) : replaceFrom !== undefined ? msgs.slice(0, replaceFrom) : msgs;
      const suppliedHistory = historyOverride ?? (retry && failed ? failed.history : undefined);
      const requestFor = (history: Msg[], supplied = suppliedHistory) => buildTurnRequest({
        turn, text, images, documentContext, suppliedHistory: supplied,
        msgs: history, cache: historyConversionCacheRef.current!, toolFollowup,
        locale,
      });
      const autoCompact = preferences?.chat.autoCompact !== false;
      /** Summarizes what no longer fits and keeps the summary with the conversation; `null` when nothing new could be. */
      const summarize = async (history: Msg[], budget: number): Promise<Msg[] | null> => {
        setContextWarning(contextCopy.summarizing);
        const summarized = await summarizeTurnHistory({ turn, msgs: history, maxContextTokens: budget, signal: controller.signal, stream: api.chatStream });
        controller.signal.throwIfAborted();
        if (!summarized) return null;
        const covered = history[summarized.through];
        // Kept with the message, so later requests start from the summary.
        setMsgs((current) => isCurrent() && current[summarized.through] === covered
          ? withContextSummary(current, summarized.through, summarized.summary)
          : current);
        return withContextSummary(history, summarized.through, summarized.summary);
      };
      /** Why a summary failed, as the note sent with the request that went without it. */
      const summaryFailure = (caught: unknown, trimmed: boolean) => {
        if (controller.signal.aborted || isIpcErrorKind(caught, "cancelled") || (caught instanceof DOMException && caught.name === "AbortError")) throw caught;
        return fillContextCopy(trimmed ? contextCopy.summaryFailed : contextCopy.summaryFailedKept, { error: caught instanceof Error ? caught.message : String(caught) });
      };
      let activeHistory = historySourceMsgs;
      let request = requestFor(activeHistory);
      // Past the threshold, by the engine's own count where it gave one, the
      // conversation is summarized first, so the request sends the summary in
      // place of what would otherwise be left out. A frozen retry or a tool
      // follow-up keeps the history it already had.
      let summarizedNote: string | null = null;
      let summaryError: unknown = null;
      if (request.needsSummary && autoCompact) {
        try {
          // In estimated tokens, so the part kept word for word fits by the engine's count.
          const summarized = await summarize(historySourceMsgs, request.messageBudget);
          if (summarized) {
            activeHistory = summarized;
            request = requestFor(summarized);
            summarizedNote = contextCopy.summarized;
          }
        } catch (caught) {
          summaryError = caught;
        }
      }
      let { bounded, sampling } = request;
      const { warnings, personalizationWarnings: turnPersonalizationWarnings } = request;
      // A failed summary already says whether the oldest messages were left out.
      const summaryFailedNote = summaryError === null ? null : summaryFailure(summaryError, bounded.trimmed);
      const contextNotes = summaryFailedNote ? [summaryFailedNote] : [...(summarizedNote ? [summarizedNote] : []), ...warnings];
      /**
       * Fits a request the engine rejected as too long to the size it named,
       * or to half of what was tried when it named none: older tool results
       * of a reply go first, otherwise the conversation is summarized, or cut
       * when it cannot be. `null` when nothing could be made smaller.
       */
      const refit = async (named: number | null, lead: string | null = null) => {
        if (named !== null) learnContextLimit(contextTarget, named);
        const size = named ?? Math.max(256, Math.floor(Math.min(request.limit.size, request.projected) / 2));
        turn.contextLimit = { size, source: "engine" };
        if (toolFollowup) {
          const pruned = pruneToolResults(bounded.messages, latestToolRound(bounded.messages), 0);
          if (pruned.pruned === 0) return null;
          setContextWarning([lead, fillContextCopy(contextCopy.toolResultsPruned, { count: pruned.pruned })].filter(Boolean).join(" "));
          return requestFor(historySourceMsgs, pruned.messages);
        }
        let history = activeHistory;
        let note: string | null = null;
        let failure: unknown = null;
        if (suppliedHistory === undefined && autoCompact) {
          try {
            const summarized = await summarize(history, Math.max(64, size * SUMMARY_THRESHOLD / request.scale - request.toolsTokens));
            if (summarized) {
              history = summarized;
              activeHistory = summarized;
              note = contextCopy.summarized;
            }
          } catch (caught) {
            failure = caught;
          }
        }
        const next = suppliedHistory === undefined ? requestFor(history) : requestFor(history, bounded.messages);
        const summarizedOk = failure === null && note !== null;
        if (failure !== null) note = summaryFailure(failure, next.bounded.trimmed);
        if (!summarizedOk && !next.bounded.trimmed) {
          setContextWarning((current) => current === contextCopy.summarizing ? null : current);
          return null;
        }
        setContextWarning([lead, note, ...next.warnings].filter(Boolean).join(" "));
        return next;
      };
      // A tool follow-up is never trimmed; what the reply's first request (or
      // a shortened tool result) reported stays shown until the reply ends.
      if (!toolFollowup) setContextWarning(contextNotes.length > 0 ? contextNotes.join(" ") : null);
      setPersonalizationWarnings(turnPersonalizationWarnings);
      // A tool follow-up carries no user input of its own: keep the original request so Retry can still resend it.
      failedRef.current = toolFollowup && failed
        ? { text: failed.text, images: failed.images, documents: failed.documents, history: bounded.messages, personalization: turn.personalization, tools: failed.tools }
        : { text, images, documents: pendingDocuments, history: bounded.messages, personalization: turn.personalization, tools: retryTools(turn.tools, turn.toolEntries) };
      // Saved with the reply so Retry survives a restart or thread switch.
      const retrySnapshot = chatRetrySnapshot(failedRef.current, hasPersonalization(turn.personalization));
      if (!retry && !toolFollowup && !regenerate && textOverride === undefined && !queued) {
        setInput(current => current === sentInput ? "" : current);
        onSkillsAccepted?.();
        setAttachments(current => current === sentAttachments ? [] : current);
        setDocuments(current => current === sentDocuments ? [] : current);
      }
      atBottomRef.current = true;
      // Read once outside the updater, which React may call more than once.
      const sentAt = Date.now();
      const restoredMetrics = metricRoundsRef.current.length > 0 ? combineResponseMetrics(metricRoundsRef.current) : undefined;
      setMsgs((messages) => {
        if (!isCurrent()) return messages;
        const current = replaceFrom !== undefined ? messages.slice(0, replaceFrom) : messages;
        const last = current[current.length - 1];
        const replaceAssistant = (retry || toolFollowup || regenerate) && last?.role === "assistant";
        const withoutDanglingAssistant = replaceAssistant ? current.slice(0, -1) : current;
        if (replaceAssistant && retry) replacedReply = last;
        // The replaced reply's file changes stay undoable from the reply that
        // takes its place; undoing them also undoes this one's.
        const fileChanges = replaceAssistant && last.fileChanges && !last.fileChanges.undone ? last.fileChanges : undefined;
        const preservedTools = replaceAssistant && last.tools?.length
          ? toolFollowup
            ? last.tools
            : priorToolCount > 0
              ? last.tools.slice(0, priorToolCount)
              : undefined
          : undefined;
        const preservedMetrics = replaceAssistant
          ? toolFollowup
            ? last.metrics
            : restoredMetrics
          : undefined;
        // A reply is stamped when it finishes, so it carries no time while it streams.
        const reply = {
          role: "assistant" as const, content: "", reasoning: "", model: turn.model, retry: retrySnapshot,
          ...(preservedTools?.length ? { tools: preservedTools } : {}),
          ...(preservedMetrics ? { metrics: preservedMetrics } : {}),
          ...(fileChanges ? { fileChanges } : {}),
        };
        if (toolFollowup) return [...withoutDanglingAssistant, reply];
        const previous = withoutDanglingAssistant[withoutDanglingAssistant.length - 1];
        // A saved snapshot always follows its own user bubble, whose stored copy may be shortened.
        const hasUserBubble = replaceFrom === undefined && previous?.role === "user" && (!!restored || !!regenerate
          || (previous.content === text && sameImages(previous.images, images) && sameDocuments(previous.documents, pendingDocuments)));
        return [...withoutDanglingAssistant, ...(hasUserBubble ? [] : [{ role: "user" as const, content: text, createdAt: sentAt, images, documents: pendingDocuments }]), reply];
      });
      assistantAppended = true;
      setReplyInProgress(true);
      const handleDelta = createStreamDeltaHandler({ streamRef, metricsRef, setPhase, scheduleAssistantRender });
      let lastLiveTelemetryAt = Number.NEGATIVE_INFINITY;
      let lastProgressReportAt = Number.NEGATIVE_INFINITY;
      let reportedDecoding = false;
      const onDelta = (delta: api.ChatDelta) => {
        if (isCurrent() && !controller.signal.aborted && ctrlRef.current === controller) {
          handleDelta(delta);
          const activeRequestId = activityRef.current?.requestId;
          if (delta.prompt_progress && metricsRef.current.firstTokenAt === undefined && activeRequestId) {
            const now = performance.now();
            if (now - lastProgressReportAt >= 250) {
              lastProgressReportAt = now;
              reportRequestUpdate({
                requestId: activeRequestId,
                phase: "prefill",
                promptTokensProcessed: delta.prompt_progress.processed,
                promptTokensTotal: delta.prompt_progress.total,
                ...(delta.prompt_progress.cache !== undefined ? { promptTokensCached: delta.prompt_progress.cache } : {}),
              });
            }
          }
          if (metricsRef.current.firstTokenAt !== undefined) {
            stopPrefillTick();
            if (!reportedDecoding && activeRequestId) {
              reportedDecoding = true;
              reportRequestUpdate({ requestId: activeRequestId, phase: "decoding" });
            }
          }
          if (delta.timings || delta.usage || delta.metrics) {
            const now = performance.now();
            if (now - lastLiveTelemetryAt >= 300) {
              const liveMetrics = snapshotMetrics();
              if (liveMetrics && (liveMetrics.pp.tokensPerSecond !== undefined || liveMetrics.tg.tokensPerSecond !== undefined)) {
                lastLiveTelemetryAt = now;
                reportChatTelemetry(turn.sessionId, "live", liveMetrics);
                if (activeRequestId) {
                  reportRequestUpdate({
                    requestId: activeRequestId,
                    ...(liveMetrics.tg.tokens !== undefined ? { decodedTokens: liveMetrics.tg.tokens } : {}),
                    ...(liveMetrics.tg.tokensPerSecond !== undefined ? { liveTps: liveMetrics.tg.tokensPerSecond } : {}),
                  });
                }
              }
            }
          }
        }
      };
      const beginPrefill = (preparationStartedAt: number) => {
        const requestStartedAt = performance.now();
        metricsRef.current = {
          preparationStartedAt,
          requestStartedAt,
          promptEstimate: estimateRequestTokens(bounded.messages, sampling.tools),
        };
        setStreamingDraft({ content: "", reasoning: "", metrics: snapshotMessageMetrics(requestStartedAt) });
        setPhase("prefill");
        reportedDecoding = false;
        lastProgressReportAt = Number.NEGATIVE_INFINITY;
        if (activityRef.current?.requestId) {
          reportRequestUpdate({ requestId: activityRef.current.requestId, phase: "prefill" });
        }
        startPrefillTick(() => isCurrent() && !controller.signal.aborted && ctrlRef.current === controller && metricsRef.current.firstTokenAt === undefined);
      };
      beginPrefill(metricsRef.current.preparationStartedAt);
      const sendRequest = () => {
        // Kept beside the engine's count, so later requests can be scaled to it.
        metricsRef.current.promptEstimate = estimateRequestTokens(bounded.messages, sampling.tools);
        return api.chatStream(turn.baseUrl, turn.apiKey, turn.model, bounded.messages, sampling, onDelta, controller.signal);
      };
      /** Makes the request fit `size`; false when nothing could be made smaller. */
      const fitTo = async (size: number | null, lead: string | null = null) => {
        const refitted = await refit(size, lead);
        if (!refitted || !isCurrent()) return false;
        ({ bounded, sampling } = refitted);
        if (failedRef.current) failedRef.current = { ...failedRef.current, history: bounded.messages };
        return true;
      };
      // A request is fitted and sent again at most once per request.
      let refitted = false;
      let full: string;
      try {
        full = await sendRequest();
      } catch (caught) {
        // Rejected as too long before anything streamed: made to fit and sent once more.
        const streamed = streamRef.current.assistant || streamRef.current.reasoning || streamRef.current.toolCalls.length > 0;
        const overflow = controller.signal.aborted || streamed ? null : contextOverflow(caught);
        stopPrefillTick();
        if (!overflow || !(await fitTo(overflow.size))) throw caught;
        refitted = true;
        streamRef.current = { assistant: "", reasoning: "", toolCalls: [] };
        beginPrefill(metricsRef.current.preparationStartedAt);
        full = await sendRequest();
      }
      if (!isCurrent()) return;
      // An engine that reports no size may drop the start of a prompt too long
      // for it instead of rejecting it, which only its count gives away. What
      // it wrote from the cut prompt is discarded and written again.
      const reportedSize = request.limit.source === "engine" || request.limit.source === "config";
      const previousPrompt = toolFollowup || suppliedHistory !== undefined ? null : previousPromptCount(activeHistory, turn.model);
      const cutSize = refitted || reportedSize || controller.signal.aborted ? null
        : silentCutSize(snapshotMetrics(), Math.ceil((metricsRef.current.promptEstimate ?? 0) * request.scale), previousPrompt);
      if (cutSize !== null) {
        stopPrefillTick();
        const refitStartedAt = performance.now();
        if (await fitTo(cutSize, contextCopy.silentCut)) {
          streamRef.current = { assistant: "", reasoning: "", toolCalls: [] };
          beginPrefill(refitStartedAt);
          full = await sendRequest();
          if (!isCurrent()) return;
        } else if (isCurrent()) {
          setContextWarning(contextCopy.silentCutKept);
        }
      }
      // Telemetry stays per request; the reply shows all of its requests.
      const responseMetrics = snapshotMetrics();
      reportCompletedChatTelemetry(turn.sessionId, responseMetrics);
      const replyMetrics = combineResponseMetrics([...metricRoundsRef.current, ...(responseMetrics ? [responseMetrics] : [])]);

      const toolCalls = streamRef.current.toolCalls.filter((call): call is api.ChatToolCall => !!call);
      // A token limit may cut off a tool name or arguments even when the
      // partial JSON parses. Keep that response instead of offering execution.
      if (toolCalls.length && streamRef.current.finishReason !== 'length') {
        // An MCP call to a tool the turn did not offer, or with arguments its
        // schema rejects, fails the reply before anything runs or adds to rounds.
        for (const call of toolCalls) if (toolSource(call.function.name, turn) === "mcp") resolveDetectedToolCall(call, turn.toolEntries);
        const { assistant: toolCallAssistant, reasoning: toolCallReasoning } = streamRef.current;
        if (responseMetrics) metricRoundsRef.current = [...metricRoundsRef.current, responseMetrics];
        cancelScheduledRender();
        setMsgs((current) => {
          if (!isCurrent()) return current;
          const last = current[current.length - 1];
          if (last?.role !== "assistant") return current;
          const next = current.slice();
          next[next.length - 1] = { ...last, content: toolCallAssistant, reasoning: toolCallReasoning, metrics: replyMetrics, finishReason: streamRef.current.finishReason };
          return next;
        });
        setStreamingDraft(null);
        // Run once this request has settled; the batch then continues the reply.
        toolBatch = {
          history: bounded.messages, calls: toolCalls, next: 0, results: [], displayErrors: [], activityIds: [],
          note: toolCallAssistant.trim(),
          reasoning: toolCallReasoning.trim() ? toolCallReasoning : "",
          limit: turn.contextLimit ?? request.limit, scale: requestScale(responseMetrics) ?? request.scale,
        };
        awaitingTool = true;
        return;
      }

      cancelScheduledRender();
      metricRoundsRef.current = [];
      const finishedAt = Date.now();
      setMsgs((current) => {
        if (!isCurrent()) return current;
        const last = current[current.length - 1];
        if (last?.role !== "assistant") return current;
        const next = current.slice();
        next[next.length - 1] = {
          ...withoutRetry(last),
          createdAt: finishedAt,
          content: full,
          reasoning: streamRef.current.reasoning,
          citations: retrievalCitations.length ? retrievalCitations : undefined,
          metrics: replyMetrics,
          finishReason: streamRef.current.finishReason,
        };
        return next;
      });
      setStreamingDraft(null);
      setError(null);
      failedRef.current = null;
      setPhase("idle");
      // Only the turn's final answer is announced - after any MCP follow-up,
      // never for a tool request, a token limit, an error, a stop or an unmount.
      if (!controller.signal.aborted && streamRef.current.finishReason !== 'length') void notifyCompletion("chat");
      if (!controller.signal.aborted) {
        onTurnCompletedRef.current?.({
          sessionId: turn.sessionId,
          baseUrl: turn.baseUrl,
          apiKey: turn.apiKey,
          model: turn.model,
          config: turn.config,
          engine: turn.engine,
        });
      }
    } catch (caught) {
      if (!isCurrent()) return;
      setContextWarning((current) => current === contextCopy.summarizing ? null : current);
      // Stopped or failed before the request went out: nothing reached the
      // conversation, so the message goes back to the user instead of vanishing.
      if (queued && !assistantAppended) onQueuedNotSent?.(queued);
      const isAbort = controller.signal.aborted || isIpcErrorKind(caught, "cancelled") || (caught instanceof DOMException && caught.name === "AbortError");
      cancelScheduledRender();
      // The stopped request's phases that never began leave earlier totals intact.
      const responseMetrics = snapshotMessageMetrics();
      const stoppedAt = Date.now();
      if (assistantAppended) {
        const partialAssistant = streamRef.current.assistant;
        const partialReasoning = streamRef.current.reasoning;
        const produced = !!(partialAssistant || partialReasoning);
        if (produced) failedRef.current = { ...(failedRef.current ?? { text, images, documents: pendingDocuments, history: [] }), partialAssistant, partialReasoning };
        // The request was issued, so its reply stays (even empty) with the exact
        // snapshot for Retry. A retry that produced nothing restores the earlier
        // reply as it was, including the measurements of the response it shows.
        setMsgs((current) => {
          if (!isCurrent()) return current;
          const last = current[current.length - 1];
          if (last?.role !== "assistant") return current;
          const next = current.slice();
          next[next.length - 1] = !produced && replacedReply
            ? replacedReply
            : { ...last, content: partialAssistant, reasoning: partialReasoning, interrupted: isAbort, failed: !isAbort, metrics: responseMetrics, createdAt: stoppedAt };
          return next;
        });
        setStreamingDraft(null);
      }
      if (isAbort) {
        setPhase("idle");
      } else {
        setError(caught instanceof Error ? caught.message : String(caught));
        setPhase("idle");
      }
    } finally {
      if (isCurrent()) {
        stopPrefillTick();
        if (!awaitingTool) {
          releaseActivity();
          turnRef.current = null;
          setReplyInProgress(false);
        }
        ctrlRef.current = null;
        setAborting(false);
        void store.refreshStatus();
        // The tool results join this turn's history and generation continues on the same snapshot.
        if (toolBatch) {
          if (activityRef.current?.requestId) {
            reportRequestUpdate({ requestId: activityRef.current.requestId, phase: "tool" });
          }
          await runToolBatch(toolBatch);
        }
      }
    }
  };

  const send = (retry = false, historyOverride?: api.ChatMessage[], canSend = true) =>
    executeSend({ retry, historyOverride, canSend });
  const sendQueued = (queued: QueuedChatMessage) => executeSend({ queued });
  const regenerate = () => executeSend({ regenerate: true });
  const continueResponse = () => {
    const last = msgs.at(-1);
    if (!canContinueChatResponse(last)) return Promise.resolve();
    return executeSend({ textOverride: translate(locale, "chat.continuePrompt") });
  };

  /** Summarizes the current conversation into a two-message checkpoint without sending tools or modifying messages on failure/abort. */
  const compact = async (focus?: string): Promise<number | null> => {
    if (isChatWorkspaceClearing() || ctrlRef.current || !baseUrl || pendingToolCall || toolCheckpoint) return null;
    if (msgs.length < 2) {
      setError(chatComposerPaletteCopy[locale].compactNeedMessages);
      return null;
    }
    const generation = turnGeneration.current;
    const isCurrent = () => generation === turnGeneration.current;
    const originalCount = msgs.length;
    const controller = new AbortController();
    ctrlRef.current = controller;
    setPhase("preparing");
    setError(null);
    streamRef.current = { assistant: "", reasoning: "", toolCalls: [] };
    cancelScheduledRender();
    metricsRef.current = { preparationStartedAt: performance.now() };
    try {
      if (!activityRef.current) {
        const requestId = crypto.randomUUID();
        const activity: { sessionId: string; requestId: string; started: boolean; unregister?: () => void } = { sessionId, requestId, started: false };
        activityRef.current = activity;
        setSessionActivity(sessionId, true);
        reportRequestStart({
          requestId,
          sessionId,
          source: "compact",
          endpoint: "chat/compact",
          model,
          phase: "preparing",
        });
        activity.unregister = registerSessionActivityCancel(sessionId, () => cancelActiveTurnRef.current());
        await api.serverActivity("start", sessionId);
        activity.started = true;
        if (activityRef.current !== activity) {
          activity.unregister?.();
          reportRequestEnd(requestId);
          endNativeActivity(sessionId);
        }
      }
      controller.signal.throwIfAborted();

      const requestConfig = structuredClone(effectiveConfig ?? store.cfg);
      const contextLimit = await resolveContextLimit({ baseUrl, apiKey, model, config: requestConfig, engine, instance: engineInstance }, controller.signal);
      // An automatic summary already stands in for the messages it covers.
      const earlier = summarizedHistory(msgs);
      const { messages, sampling } = buildCompactionRequest({ msgs: earlier.messages, previousSummary: earlier.summary, focus, config: requestConfig, engine, contextLimit });
      const handleDelta = createStreamDeltaHandler({
        streamRef,
        metricsRef,
        setPhase,
        scheduleAssistantRender: () => {},
      });
      metricsRef.current.requestStartedAt = performance.now();
      setPhase("prefill");
      if (activityRef.current?.requestId) {
        reportRequestUpdate({ requestId: activityRef.current.requestId, phase: "prefill" });
      }
      let compactDecodingReported = false;
      const full = await api.chatStream(baseUrl, apiKey, model, messages, sampling, (delta) => {
        if (isCurrent() && !controller.signal.aborted && ctrlRef.current === controller) {
          handleDelta(delta);
          if (!compactDecodingReported && metricsRef.current.firstTokenAt !== undefined && activityRef.current?.requestId) {
            compactDecodingReported = true;
            reportRequestUpdate({ requestId: activityRef.current.requestId, phase: "decoding" });
          }
        }
      }, controller.signal);
      if (!isCurrent()) return null;

      const summary = (full || streamRef.current.assistant).trim();
      if (!summary) throw new Error(chatComposerPaletteCopy[locale].compactEmpty);

      const responseMetrics = snapshotMetrics();
      reportCompletedChatTelemetry(sessionId, responseMetrics);
      const finishedAt = Date.now();
      const marker = chatComposerPaletteCopy[locale].compactMarker.replace("{count}", String(originalCount));
      setMsgs([
        { role: "user", content: marker, createdAt: finishedAt },
        {
          role: "assistant",
          content: summary,
          createdAt: finishedAt,
          model,
          // The summary request read the whole conversation; its prompt count
          // says nothing about what the next request will fill.
          metrics: responseMetrics && withoutContextCount(responseMetrics),
          finishReason: streamRef.current.finishReason,
        },
      ]);
      failedRef.current = null;
      supersededRef.current = null;
      historyConversionCacheRef.current = createHistoryConversionCache();
      setError(null);
      setPhase("idle");
      return originalCount;
    } catch (caught) {
      if (!isCurrent()) return null;
      const isAbort = controller.signal.aborted || isIpcErrorKind(caught, "cancelled") || (caught instanceof DOMException && caught.name === "AbortError");
      if (!isAbort) setError(caught instanceof Error ? caught.message : String(caught));
      setPhase("idle");
      return null;
    } finally {
      if (isCurrent()) {
        releaseActivity();
        ctrlRef.current = null;
        setAborting(false);
        void store.refreshStatus();
      }
    }
  };

  const stop = () => {
    setAborting(true);
    ctrlRef.current?.abort();
  };

  return {
    error, errorIsRejection, setError, contextWarning, personalizationWarnings, contextSources,
    aborting, replyInProgress, pendingToolCall, toolCheckpoint, toolCallInProgress, streamingDraftStore, failedRef, canRetry, retryUnavailable, retryToolsMissing,
    send, sendQueued, regenerate, continueResponse, compact, approvePendingTool, rejectPendingTool,
    continueToolCheckpoint, wrapUpToolCheckpoint, dismissToolCheckpoint, stop, resetChatState,
  };
}
