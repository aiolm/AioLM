import type * as api from "@/shared/api/types";
import type { DocumentAttachment, ImageAttachment } from "@/shared/api/types/media";
import type { StreamMetrics, StreamTimings, StreamUsage } from "@/shared/api/sse";
import type { ResponseMetrics } from "@/shared/lib/metrics";
import type { TurnPersonalization } from "../context/chatPersonalization";
import type { ContextLimit } from "../context/contextLimit";
import type { ChatHistoryMessage, ChatRetryTool } from "@/shared/api/types/conversations";
import type { ChatToolApprovalRequest } from "@/shared/api/chatTools";
import type { ToolLoopKind } from "./toolLoopGuard";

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
  /**
   * Set for an edited message: it takes the place of the message at `index`
   * and everything after it, once its request goes out. `total` is how many
   * messages the conversation had, so a conversation that changed since is
   * never cut at the wrong place.
   */
  replaces?: { index: number; total: number };
}

export interface RequestMetricsAccumulator {
  preparationStartedAt: number;
  /** AioLM's estimate of the prompt sent, kept beside the engine's count. */
  promptEstimate?: number;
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
  /** Human-facing error per finished call (aligned with `results`). */
  displayErrors?: Array<string | undefined>;
  /** The activity row of each call, by call position. */
  activityIds: string[];
  /** What the model wrote before the calls; shown on the first row. */
  note: string;
  /** What the model thought before the calls; shown on the first row. */
  reasoning: string;
  /** The skill a call read, named if its result overflows the budget. */
  skillName?: string;
  /** The context the reply's requests may fill. */
  limit: ContextLimit;
  /** Engine tokens per estimated token, from the request that made the calls. */
  scale: number;
}

/**
 * A reply paused after hitting its tool-round budget or a detected loop.
 * Full tool call/result history stays in memory so the user can continue
 * seamlessly, ask the model to summarize and finish, or stop cleanly.
 */
export interface PausedToolCheckpoint {
  reason: "round_limit" | "loop_detected";
  roundsCompleted: number;
  /** Rounds added on Continue (`0` means unlimited). */
  continueRounds: number;
  loopKind?: ToolLoopKind;
  loopCount?: number;
  toolName?: string;
  detail?: string;
}

const CONTINUABLE_TOOL_STATUSES = new Set(["done", "failed", "cancelled", "rejected"]);

/** A partial, stopped or failed reply with sendable output can be continued as a new user turn. */
export function canContinueChatResponse(message: ChatHistoryMessage | undefined): boolean {
  if (message?.role !== "assistant") return false;
  if (message.finishReason !== "length" && message.interrupted !== true && message.failed !== true) return false;
  if (message.content.trim().length > 0) return true;
  return message.tools?.some((row) => CONTINUABLE_TOOL_STATUSES.has(row.status)) === true;
}
