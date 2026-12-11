import type * as api from "../../../shared/api/types";
import type { DocumentAttachment, ImageAttachment } from "../../../shared/api/mediaTypes";
import type { StreamMetrics, StreamTimings, StreamUsage } from "../../../shared/api/sse";
import type { ResponseMetrics } from "../../../shared/lib/metrics";
import type { TurnPersonalization } from "../context/chatPersonalization";
import type { ChatRetryTool } from "../../../shared/api/conversationTypes";

export type ChatPhase = "idle" | "preparing" | "prefill" | "decoding";

export interface FailedRequest {
  text: string;
  images: ImageAttachment[];
  documents: DocumentAttachment[];
  history: api.ChatMessage[];
  /** The turn's local instructions and skills, reused as-is by a retry. */
  personalization?: TurnPersonalization | null;
  /** The MCP tools the turn offered; a retry of a tool turn needs the same ones. */
  tools?: ChatRetryTool[];
  partialAssistant?: string;
  partialReasoning?: string;
}

/**
 * A message taken out of the composer before its turn could start. It keeps
 * everything the composer held at that moment, so later edits to the composer
 * never change what is sent.
 */
export interface QueuedChatMessage {
  id: string;
  text: string;
  images: ImageAttachment[];
  documents: DocumentAttachment[];
  skillIds: string[];
}

export interface RequestMetricsAccumulator {
  preparationStartedAt: number;
  requestStartedAt?: number;
  firstTokenAt?: number;
  lastTokenAt?: number;
  usage?: StreamUsage;
  timings?: StreamTimings;
  serverMetrics?: StreamMetrics;
}

export interface StreamingDraft {
  content: string;
  reasoning: string;
  metrics?: ResponseMetrics;
}

export interface PendingToolCall {
  serverId: string;
  serverName: string;
  toolName: string;
  call: api.ChatToolCall;
  argumentsValue: Record<string, unknown>;
}
