import { useRef, useState } from "react";
import { buildResponseMetrics, combineResponseMetrics, type ResponseMetrics } from "@/shared/lib/metrics";
import type { RequestMetricsAccumulator } from "../../lib/send/chatSendTypes";
import type { StreamAccumulator } from "../../lib/send/chatSendHelpers";
import { createStreamingDraftStore } from "../../lib/send/streamingDraftStore";

/** Animation frames update only the draft subscriber, never the full panel. */
export function useChatStreamingDraft() {
  const [streamingDraftStore] = useState(createStreamingDraftStore);
  const setStreamingDraft = streamingDraftStore.setDraft;
  const renderFrameRef = useRef<number | null>(null);
  const streamRef = useRef<StreamAccumulator>({ assistant: "", reasoning: "", toolCalls: [] });
  const metricsRef = useRef<RequestMetricsAccumulator>({ preparationStartedAt: 0 });
  /** Finished earlier requests of the reply being written, when tool calls split it. */
  const metricRoundsRef = useRef<ResponseMetrics[]>([]);
  const streamResponsesRef = useRef(true);
  const cancelScheduledRender = () => {
    if (renderFrameRef.current !== null) {
      window.cancelAnimationFrame(renderFrameRef.current);
      renderFrameRef.current = null;
    }
  };

  const snapshotMetrics = (now = performance.now()) => {
    const current = metricsRef.current;
    if (current.requestStartedAt === undefined) return undefined;
    return buildResponseMetrics(current.usage, current.timings, {
      preparationMs: current.requestStartedAt - current.preparationStartedAt,
      firstTokenMs: current.firstTokenAt === undefined ? undefined : current.firstTokenAt - current.requestStartedAt,
      requestMs: now - current.requestStartedAt,
    }, current.serverMetrics);
  };

  /** The reply's measurements: earlier requests of this turn plus the current one. */
  const snapshotMessageMetrics = (now = performance.now()) =>
    combineResponseMetrics(metricRoundsRef.current, snapshotMetrics(now));

  const scheduleAssistantRender = () => {
    if (renderFrameRef.current !== null) return;
    renderFrameRef.current = window.requestAnimationFrame(() => {
      renderFrameRef.current = null;
      const { assistant, reasoning } = streamRef.current;
      setStreamingDraft({
        content: streamResponsesRef.current ? assistant : "",
        reasoning: streamResponsesRef.current ? reasoning : "",
        metrics: snapshotMessageMetrics(),
      });
    });
  };

  return { streamingDraftStore, setStreamingDraft, renderFrameRef, streamRef, metricsRef, metricRoundsRef, streamResponsesRef, cancelScheduledRender, snapshotMetrics, snapshotMessageMetrics, scheduleAssistantRender };
}
