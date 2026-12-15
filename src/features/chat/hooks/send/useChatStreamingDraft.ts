import { useCallback, useRef, useState } from "react";
import { buildResponseMetrics, combineResponseMetrics, type ResponseMetrics } from "@/shared/lib/metrics";
import type { RequestMetricsAccumulator } from "../../lib/send/chatSendTypes";
import type { StreamAccumulator } from "../../lib/send/chatSendHelpers";
import { createStreamingDraftStore } from "../../lib/send/streamingDraftStore";

const PREFILL_TICK_MS = 250;

/** Animation frames update only the draft subscriber, never the full panel. */
export function useChatStreamingDraft() {
  const [streamingDraftStore] = useState(createStreamingDraftStore);
  const setStreamingDraft = streamingDraftStore.setDraft;
  const renderFrameRef = useRef<number | null>(null);
  const prefillTickRef = useRef<number | null>(null);
  const streamRef = useRef<StreamAccumulator>({ assistant: "", reasoning: "", toolCalls: [] });
  const metricsRef = useRef<RequestMetricsAccumulator>({ preparationStartedAt: 0 });
  /** Finished earlier requests of the reply being written, when tool calls split it. */
  const metricRoundsRef = useRef<ResponseMetrics[]>([]);
  const stopPrefillTick = useCallback(() => {
    if (prefillTickRef.current !== null) {
      window.clearInterval(prefillTickRef.current);
      prefillTickRef.current = null;
    }
  }, []);
  const cancelScheduledRender = useCallback(() => {
    stopPrefillTick();
    if (renderFrameRef.current !== null) {
      window.cancelAnimationFrame(renderFrameRef.current);
      renderFrameRef.current = null;
    }
  }, [stopPrefillTick]);

  const snapshotMetrics = useCallback((now = performance.now()) => {
    const current = metricsRef.current;
    if (current.requestStartedAt === undefined) return undefined;
    return buildResponseMetrics(current.usage, current.timings, {
      preparationMs: current.requestStartedAt - current.preparationStartedAt,
      firstTokenMs: current.firstTokenAt === undefined ? undefined : current.firstTokenAt - current.requestStartedAt,
      requestMs: now - current.requestStartedAt,
      promptEstimate: current.promptEstimate,
    }, current.serverMetrics);
  }, []);

  /** The reply's measurements: earlier requests of this turn plus the current one. */
  const snapshotMessageMetrics = useCallback((now = performance.now()) =>
    combineResponseMetrics(metricRoundsRef.current, snapshotMetrics(now)), [snapshotMetrics]);

  const scheduleAssistantRender = useCallback(() => {
    if (renderFrameRef.current !== null) return;
    renderFrameRef.current = window.requestAnimationFrame(() => {
      renderFrameRef.current = null;
      const { assistant, reasoning } = streamRef.current;
      setStreamingDraft({
        content: assistant,
        reasoning,
        metrics: snapshotMessageMetrics(),
      });
    });
  }, [setStreamingDraft, snapshotMessageMetrics]);

  const startPrefillTick = useCallback((shouldTick: () => boolean) => {
    stopPrefillTick();
    prefillTickRef.current = window.setInterval(() => {
      if (!shouldTick()) {
        stopPrefillTick();
        return;
      }
      scheduleAssistantRender();
    }, PREFILL_TICK_MS);
  }, [scheduleAssistantRender, stopPrefillTick]);

  return {
    streamingDraftStore, setStreamingDraft, renderFrameRef, streamRef, metricsRef, metricRoundsRef,
    cancelScheduledRender, snapshotMetrics, snapshotMessageMetrics, scheduleAssistantRender,
    startPrefillTick, stopPrefillTick,
  };
}
