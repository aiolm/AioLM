import type { ChatHistoryMessage } from "@/shared/api/types/conversations";
import type { ResponseMetrics } from "@/shared/lib/metrics";
import { estimateChatTokens, estimateMessageTokens, estimateTextTokens } from "../chatUtils";
import { summarizedHistory, summaryRequestMessages } from "../send/chatCompaction";

/**
 * Engine tokens per estimated token that a count may imply and still be
 * trusted. Text estimates stay well within this of any tokenizer; a count
 * outside it is not a count of the whole prompt (an engine that leaves out
 * its cached part, or one that cut the prompt) and is not used to scale.
 */
const MIN_SCALE = 0.5;
export const MAX_SCALE = 4;

/**
 * How the engine counted one request against AioLM's estimate of it, or
 * `null` when it gave no count or one that cannot be the whole prompt.
 */
export function requestScale(metrics: ResponseMetrics | undefined): number | null {
  const counted = metrics?.contextTokens;
  const estimated = metrics?.promptEstimate;
  if (counted === undefined || estimated === undefined || estimated <= 0) return null;
  const scale = counted / estimated;
  return scale >= MIN_SCALE && scale <= MAX_SCALE ? scale : null;
}

/**
 * Calibrated engine tokens per estimated token from the newest reply this
 * model (when given) counted with a valid estimate ratio, or `null` when none.
 */
export function calibratedScale(msgs: readonly ChatHistoryMessage[], model?: string): number | null {
  for (let index = msgs.length - 1; index >= 0; index -= 1) {
    const message = msgs[index]!;
    if (message.role !== "assistant") continue;
    if (model && message.model && message.model !== model) continue;
    const scale = requestScale(message.metrics?.requests?.[0] ?? message.metrics);
    if (scale !== null) return scale;
  }
  return null;
}

/**
 * Engine tokens per estimated token for this conversation, from the newest
 * reply the engine counted: its first request holds the conversation itself,
 * not tool results. 1 when no reply was counted.
 */
export function conversationScale(msgs: readonly ChatHistoryMessage[], model?: string): number {
  return calibratedScale(msgs, model) ?? 1;
}

export interface PreviousPromptCount {
  contextTokens: number;
  promptEstimate: number;
}

/**
 * The newest prompt count and matching estimate after the latest summary (for
 * `model` when given), used to spot an engine silently plateauing at a ceiling.
 */
export function previousPromptCount(msgs: readonly ChatHistoryMessage[], model?: string): PreviousPromptCount | null {
  const { covered } = summarizedHistory(msgs);
  for (let index = msgs.length - 1; index >= covered; index -= 1) {
    const message = msgs[index]!;
    if (message.role !== "assistant") continue;
    if (model && message.model && message.model !== model) continue;
    const first = message.metrics?.requests?.[0] ?? message.metrics;
    if (first?.contextTokens !== undefined && first.promptEstimate !== undefined && first.promptEstimate > 0) {
      return { contextTokens: first.contextTokens, promptEstimate: first.promptEstimate };
    }
  }
  return null;
}

/** Guard against APIs reporting hidden unstreamed reasoning inside `completion_tokens`. */
const MAX_OUTPUT_SCALE = 6;

/**
 * Output tokens left in the conversation by `message` for subsequent turns:
 * uses the engine's decode count when the request had no reasoning or tool
 * overhead (or splits `tg.tokens` proportionally between visible content and
 * reasoning when reasoning was streamed), falling back to a scaled estimate.
 */
export function replyOutputTokens(message: ChatHistoryMessage, scale = 1): number {
  const contentEstimate = estimateTextTokens(message.content);
  if (contentEstimate === 0) return 0;
  const requests = message.metrics?.requests;
  const last = requests?.length ? requests[requests.length - 1] : message.metrics;
  const endedWithToolCalls = Boolean(
    message.toolRound
    || message.finishReason === "tool_calls"
    || (message.tools?.length && (!requests || requests.length <= 1)),
  );
  const decoded = !endedWithToolCalls ? last?.tg.tokens : undefined;
  if (decoded !== undefined && decoded > 0) {
    const reasoningEstimate = estimateTextTokens(message.reasoning ?? "");
    if (reasoningEstimate > 0) {
      return Math.round(decoded * (contentEstimate / (contentEstimate + reasoningEstimate))) + 4;
    }
    if (decoded <= Math.max(contentEstimate * MAX_OUTPUT_SCALE, 32)) {
      return decoded + 4;
    }
  }
  return Math.ceil(estimateMessageTokens({ role: "assistant", content: message.content }) * scale);
}

/**
 * What a reply leaves in the conversation for later requests: the engine's
 * count for the prompt of its first request (everything before the reply,
 * its question included) and the reply's own text, which later requests send
 * back. Its reasoning and tool results are not sent again, so they are not
 * counted. `null` when the engine gave no prompt count.
 */
export function replyContextTokens(message: ChatHistoryMessage): number | null {
  const first = message.metrics?.requests?.[0] ?? message.metrics;
  if (first?.contextTokens === undefined) return null;
  return first.contextTokens + replyOutputTokens(message, requestScale(first) ?? 1);
}

/** The metrics without prompt counts, for a reply whose request was not the conversation itself. */
export function withoutContextCount(metrics: ResponseMetrics): ResponseMetrics {
  const next: ResponseMetrics = { ...metrics };
  delete next.contextTokens;
  if (next.requests) next.requests = next.requests.map(withoutContextCount);
  return next;
}

/** How much the conversation fills, where it is counted, and the model that counted. */
export interface MeasuredContext {
  tokens: number;
  /** The reply counted; -1 when the conversation was only estimated. */
  index: number;
  model?: string;
  /** No reply was counted by the engine, so the text was estimated. */
  estimated?: boolean;
}

/**
 * The newest reply the engine counted, among the messages still sent word
 * for word: a count from before the newest summary no longer describes what
 * is sent.
 */
export function measuredContext(msgs: readonly ChatHistoryMessage[]): MeasuredContext | null {
  const { covered } = summarizedHistory(msgs);
  for (let index = msgs.length - 1; index >= covered; index -= 1) {
    const message = msgs[index]!;
    if (message.role !== "assistant") continue;
    const tokens = replyContextTokens(message);
    if (tokens !== null) return { tokens, index, ...(message.model ? { model: message.model } : {}) };
  }
  return null;
}

function isSettledAssistantReply(message: ChatHistoryMessage): boolean {
  return message.role === "assistant" && (
    message.createdAt !== undefined
    || message.metrics !== undefined
    || message.content.length > 0
    || Boolean(message.reasoning)
    || message.interrupted === true
    || message.failed === true
    || Boolean(message.tools?.length)
  );
}

function historyMessageTokens(message: ChatHistoryMessage, scale: number): number {
  if (message.role === "assistant") return replyOutputTokens(message, scale);
  const imageCount = (message.images ?? []).filter((image) => (image.kind ?? "image") === "image").length;
  return Math.ceil((estimateMessageTokens({ role: message.role, content: message.content }) + imageCount * 256) * scale);
}

/**
 * How much the conversation fills: the engine's count where it gave one (plus
 * any newer uncounted turns), otherwise an estimate of settled messages,
 * summary included, for an engine that reports no counts. `null` before the
 * first settled reply.
 */
export function conversationContext(msgs: readonly ChatHistoryMessage[], model?: string): MeasuredContext | null {
  const scale = conversationScale(msgs, model);
  const measured = measuredContext(msgs);
  if (measured) {
    const trailing = msgs.slice(measured.index + 1);
    if (trailing.length === 0) return measured;
    const added = trailing.reduce((total, message) => total + historyMessageTokens(message, scale), 0);
    return added === 0 ? measured : { ...measured, tokens: measured.tokens + added };
  }
  if (!msgs.some(isSettledAssistantReply)) return null;
  const { summary, messages } = summarizedHistory(msgs);
  const summaryTokens = summary ? Math.ceil(estimateChatTokens(summaryRequestMessages(summary)) * scale) : 0;
  const historyTokens = messages.reduce((total, message) => total + historyMessageTokens(message, scale), 0);
  return { tokens: summaryTokens + historyTokens, index: -1, estimated: true };
}

/** Smallest prompt an engine that cuts silently is taken to have kept: no chat engine runs with less. */
const MIN_CUT_TOKENS = 1024;
/** Below this share of what was sent, a count means the engine dropped part of the prompt. */
const CUT_SHARE = 0.6;
/** Relative growth in estimated prompt size required before checking for a silent ceiling plateau. */
const PLATEAU_GROWTH_RATIO = 1.15;
/** Minimum absolute token growth required before checking for a silent ceiling plateau. */
const PLATEAU_GROWTH_MIN_TOKENS = 128;
/** Tolerance for a plateaued engine count relative to the previous turn's count. */
const PLATEAU_CEILING_TOLERANCE = 1.02;

/**
 * Whether an engine dropped part of a request without saying so, as some do
 * instead of rejecting a prompt longer than their context: either it counted
 * far fewer tokens than were sent (Condition A), or the sent prompt grew
 * significantly since the previous turn without the engine's count growing
 * (Condition B). Returns the prompt size it evidently runs with, or `null`.
 */
export function silentCutSize(
  metrics: ResponseMetrics | undefined,
  expectedTokens: number,
  previous?: PreviousPromptCount | null,
): number | null {
  const counted = metrics?.contextTokens;
  if (counted === undefined || counted < MIN_CUT_TOKENS) return null;
  // Added even where the count already holds it: an engine that leaves its
  // cached part out of the count must not look as if it cut the prompt.
  const whole = counted + (metrics?.cachedTokens ?? 0);
  if (expectedTokens > 0 && whole < expectedTokens * CUT_SHARE) return counted;
  const currentEstimate = metrics?.promptEstimate;
  if (
    previous
    && currentEstimate !== undefined
    && currentEstimate >= previous.promptEstimate * PLATEAU_GROWTH_RATIO
    && currentEstimate - previous.promptEstimate >= PLATEAU_GROWTH_MIN_TOKENS
    && whole <= previous.contextTokens * PLATEAU_CEILING_TOLERANCE
  ) {
    return counted;
  }
  return null;
}
