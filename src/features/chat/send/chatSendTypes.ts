import type * as api from "../../../shared/api/types";
import type { DocumentAttachment, ImageAttachment } from "../../../shared/api/mediaTypes";
import type { StreamMetrics, StreamTimings, StreamUsage } from "../../../shared/api/sse";
import type { ResponseMetrics } from "../../../shared/lib/metrics";
import type { TurnPersonalization } from "../context/chatPersonalization";
import type { ChatRetryTool } from "../../../shared/api/conversationTypes";
import type { ChatToolApprovalRequest } from "../../../shared/api/chatTools";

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

/** An MCP call waiting for approval; every MCP call asks. */
export interface PendingMcpToolCall {
  kind?: "mcp";
  serverId: string;
  serverName: string;
  toolName: string;
  call: api.ChatToolCall;
  argumentsValue: Record<string, unknown>;
}

/** A built-in file or command call the native side asked to approve. */
export interface PendingBuiltinToolCall {
  kind: "builtin";
  toolName: string;
  call: api.ChatToolCall;
  argumentsValue: Record<string, unknown>;
  request: ChatToolApprovalRequest;
}

export type PendingToolCall = PendingMcpToolCall | PendingBuiltinToolCall;

/**
 * The tool calls of one model response, run in order. A call that waits for
 * approval pauses the batch; the rest run once it is answered.
 */
export interface ToolBatch {
  /** The request history the calls answer, before the assistant's tool calls. */
  history: api.ChatMessage[];
  calls: api.ChatToolCall[];
  /** The next call to run. */
  next: number;
  /** One `tool` message per finished call, in call order. */
  results: api.ChatMessage[];
  /** The activity row of each call, by call position. */
  activityIds: string[];
  /** What the model wrote before the calls; shown on the first row. */
  note: string;
  /** The skill a call read, named if its result overflows the budget. */
  skillName?: string;
  runtimeContext: boolean;
  maxContextTokens: number;
}
