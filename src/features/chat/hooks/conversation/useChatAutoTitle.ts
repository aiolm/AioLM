import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as api from "@/shared/api/index";
import { isIpcErrorKind } from "@/shared/api/ipcError";
import type { ChatHistoryMessage, ChatThread, ChatWorkspaceClearDetail } from "@/shared/api/types/conversations";
import { loadedModelPath } from "@/shared/runtime/loadedModel";
import { isServerRunning } from "@/shared/runtime/serverLifecycle";
import { sessionConfig, sessionDefinitionFromStatus } from "@/shared/runtime/sessionUtils";
import type { ModelSettingsContext } from "@/shared/state/modelSettingsContext";
import { registerSessionActivityCancel } from "@/shared/state/sessionActivity";
import type { AppStore } from "@/shared/state/store";
import { CHAT_WORKSPACE_CLEAR_EVENT } from "../../lib/history/chatHistory";
import { isGeneratedChatTitle } from "../../lib/history/chatThreadTitle";
import { ChatTitleTimeoutError, TITLE_MAX_TOKENS, generateChatTitle, type ChatTitleTarget } from "../../lib/history/chatTitleGeneration";
import type { ChatSessionList } from "./useChatSession";
import type { ChatThreadPatch } from "./useChatThreads";

const isChatCapable = (status: Pick<api.SessionStatus, "engine">) =>
  status.engine?.chat_supported !== false && (status.engine?.tasks?.includes("generate") ?? true);

function resolveTitleTargetForId(
  sessionId: string,
  store: AppStore,
  sessions: readonly api.SessionStatus[],
  modelSettings: ModelSettingsContext | null,
): ChatTitleTarget | null {
  if (sessionId === "default") {
    const status = store.status;
    if (!isServerRunning(status.state) || !isChatCapable(status) || !status.url || !status.api_key) return null;
    const model = loadedModelPath(status, store.cfg?.active_model ?? "");
    if (!model) return null;
    const targetConfig = store.cfg ?? null;
    const config = targetConfig
      ? (modelSettings?.getRequestConfig("default", targetConfig, status)
        ?? { ...targetConfig, ...status.execution, active_model: model })
      : null;
    return { sessionId: "default", baseUrl: status.url, apiKey: status.api_key, model, config, engine: status.engine };
  }

  const session = sessions.find((item) => item.id === sessionId);
  if (!session || !isServerRunning(session.state) || !isChatCapable(session) || !session.url || !session.api_key) {
    return null;
  }
  const definition = store.cfg?.sessions?.find((item) => item.id === sessionId)
    ?? (store.cfg ? sessionDefinitionFromStatus(session, store.cfg) : undefined);
  const configuredModel = definition?.models.primary_model ?? session.model ?? "";
  const model = loadedModelPath(session, configuredModel);
  if (!model) return null;
  const targetConfig = store.cfg && definition ? sessionConfig(store.cfg, definition) : store.cfg ?? null;
  const config = targetConfig
    ? (modelSettings?.getRequestConfig(sessionId, targetConfig, session)
      ?? { ...targetConfig, ...session.execution, active_model: model })
    : null;
  return { sessionId, baseUrl: session.url, apiKey: session.api_key, model, config, engine: session.engine };
}

export function resolveTitleTarget(
  threadSessionId: string | undefined,
  store: AppStore,
  namedSessions: readonly api.SessionStatus[],
  modelSettings: ModelSettingsContext | null,
  preferredSessionId?: string,
): ChatTitleTarget | null {
  const candidates = new Set<string>();
  if (threadSessionId?.trim()) candidates.add(threadSessionId.trim());
  if (preferredSessionId?.trim()) candidates.add(preferredSessionId.trim());
  candidates.add("default");
  for (const session of namedSessions) {
    if (session.id && session.id !== "default") candidates.add(session.id);
  }
  for (const id of candidates) {
    const target = resolveTitleTargetForId(id, store, namedSessions, modelSettings);
    if (target) return target;
  }
  return null;
}

interface UseChatAutoTitleOptions {
  store: AppStore;
  sessionList: ChatSessionList;
  modelSettings: ModelSettingsContext | null;
  preferredSessionId?: string;
  threads: readonly ChatThread[];
  updateThread: (id: string, patch: ChatThreadPatch, touch?: boolean) => void;
  onManualError: () => void;
}

export function useChatAutoTitle({
  store,
  sessionList,
  modelSettings,
  preferredSessionId,
  threads,
  updateThread,
  onManualError,
}: UseChatAutoTitleOptions) {
  const [namingIds, setNamingIds] = useState<ReadonlySet<string>>(() => new Set());
  const controllersRef = useRef(new Map<string, { controller: AbortController; runId: number }>());
  const nextRunIdRef = useRef(0);
  const unmountedRef = useRef(false);

  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  const onManualErrorRef = useRef(onManualError);
  onManualErrorRef.current = onManualError;
  const resolveContextRef = useRef({ store, sessions: sessionList.sessions, modelSettings, preferredSessionId });
  resolveContextRef.current = { store, sessions: sessionList.sessions, modelSettings, preferredSessionId };

  const addNamingId = useCallback((threadId: string) => {
    if (unmountedRef.current) return;
    setNamingIds((current) => {
      if (current.has(threadId)) return current;
      const next = new Set(current);
      next.add(threadId);
      return next;
    });
  }, []);

  const removeNamingId = useCallback((threadId: string) => {
    if (unmountedRef.current) return;
    setNamingIds((current) => {
      if (!current.has(threadId)) return current;
      const next = new Set(current);
      next.delete(threadId);
      return next;
    });
  }, []);

  const cancel = useCallback((threadId: string) => {
    const active = controllersRef.current.get(threadId);
    if (!active) return;
    controllersRef.current.delete(threadId);
    active.controller.abort();
    removeNamingId(threadId);
  }, [removeNamingId]);

  const cancelAll = useCallback(() => {
    for (const active of controllersRef.current.values()) active.controller.abort();
    controllersRef.current.clear();
    if (!unmountedRef.current) {
      setNamingIds((current) => (current.size === 0 ? current : new Set()));
    }
  }, []);

  useEffect(() => {
    unmountedRef.current = false;
    const onClear = (event: Event) => {
      if ((event as CustomEvent<ChatWorkspaceClearDetail>).detail.state === "clearing") cancelAll();
    };
    window.addEventListener(CHAT_WORKSPACE_CLEAR_EVENT, onClear);
    return () => {
      unmountedRef.current = true;
      window.removeEventListener(CHAT_WORKSPACE_CLEAR_EVENT, onClear);
      cancelAll();
    };
  }, [cancelAll]);

  const run = useCallback(async (
    threadId: string,
    messages: readonly ChatHistoryMessage[],
    target: ChatTitleTarget,
    mode: "auto" | "manual",
  ) => {
    cancel(threadId);
    const controller = new AbortController();
    const requestId = crypto.randomUUID();
    const runId = ++nextRunIdRef.current;
    controllersRef.current.set(threadId, { controller, runId });
    addNamingId(threadId);
    const unregisterCancel = registerSessionActivityCancel(target.sessionId, () => controller.abort());
    let telemetryStarted = false;
    const isStillCurrent = () =>
      !unmountedRef.current
      && controllersRef.current.get(threadId)?.runId === runId
      && !controller.signal.aborted;

    try {
      const title = await generateChatTitle({
        target,
        msgs: messages,
        signal: controller.signal,
        onRequestStart: () => {
          try {
            if (typeof api.isNativeRuntimeAvailable === "function" && api.isNativeRuntimeAvailable() && typeof api.telemetryRequestStart === "function") {
              telemetryStarted = true;
              void api.telemetryRequestStart({
                requestId,
                sessionId: target.sessionId,
                source: "title",
                endpoint: "chat/title",
                model: target.model,
                phase: "prefill",
                maxTokens: TITLE_MAX_TOKENS,
              }).catch(() => undefined);
            }
          } catch {
            // Partial Vitest mocks omit telemetry helpers.
          }
        },
        onFirstToken: () => {
          try {
            if (telemetryStarted && typeof api.telemetryRequestUpdate === "function") {
              void api.telemetryRequestUpdate({ requestId, phase: "decoding" }).catch(() => undefined);
            }
          } catch {
            // Partial Vitest mocks omit telemetry helpers.
          }
        },
      });
      if (!isStillCurrent()) return;

      const latest = threadsRef.current.find((thread) => thread.id === threadId);
      if (!latest) return;
      if (mode === "auto" && (latest.titleSource === "user" || (!isGeneratedChatTitle(latest.title) && latest.titleSource !== "fallback"))) {
        return;
      }

      if (title) {
        updateThread(threadId, { title, titleSource: "auto" }, false);
      } else if (mode === "manual") {
        onManualErrorRef.current();
      }
    } catch (caught) {
      if (mode !== "manual") return;
      // Only a user cancellation is silent; a timeout error is a failure of its own.
      const isAbort = !(caught instanceof ChatTitleTimeoutError) && (controller.signal.aborted
        || isIpcErrorKind(caught, "cancelled")
        || (caught instanceof DOMException && caught.name === "AbortError"));
      if (!isAbort && !unmountedRef.current && controllersRef.current.get(threadId)?.runId === runId) {
        onManualErrorRef.current();
      }
    } finally {
      unregisterCancel();
      if (telemetryStarted) {
        try {
          if (typeof api.isNativeRuntimeAvailable === "function" && api.isNativeRuntimeAvailable() && typeof api.telemetryRequestEnd === "function") {
            void api.telemetryRequestEnd(requestId).catch(() => undefined);
          }
        } catch {
          // Partial Vitest mocks omit telemetry helpers.
        }
      }
      if (controllersRef.current.get(threadId)?.runId === runId) {
        controllersRef.current.delete(threadId);
        removeNamingId(threadId);
      }
    }
  }, [addNamingId, cancel, removeNamingId, updateThread]);

  const generateAuto = useCallback((
    threadId: string,
    messages: readonly ChatHistoryMessage[],
    target: ChatTitleTarget,
  ) => {
    void run(threadId, messages, target, "auto");
  }, [run]);

  const generateManual = useCallback((
    thread: ChatThread,
    messages: readonly ChatHistoryMessage[],
  ) => {
    const { store: currentStore, sessions, modelSettings: settings, preferredSessionId: preferred } = resolveContextRef.current;
    const target = resolveTitleTarget(thread.sessionId, currentStore, sessions, settings, preferred);
    if (!target) {
      onManualErrorRef.current();
      return;
    }
    void run(thread.id, messages, target, "manual");
  }, [run]);

  const canRegenerateTitle = useMemo(
    () => resolveTitleTarget(undefined, store, sessionList.sessions, modelSettings, preferredSessionId) !== null,
    [store, sessionList.sessions, modelSettings, preferredSessionId],
  );

  return { namingIds, canRegenerateTitle, generateAuto, generateManual, cancel, cancelAll };
}
