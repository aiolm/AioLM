import type { ChatHistoryMessage } from "@/shared/api/types/conversations";
import type { EngineInfo } from "@/shared/api/providers";
import type { AppConfig, ChatMessage, ChatSampling } from "@/shared/api/types";
import { CHAT_REQUEST_FALLBACKS } from "./chatRequestFallbacks";
import { formatToolWorkDigest, UNDONE_FILE_CHANGES_NOTE } from "./chatSendHelpers";
import { normalizeDisplayPath } from "@/shared/lib/displayPaths";
import { capMaxTokens, estimateChatTokens, estimateMessageTokens, estimateTextTokens, trimChatHistory } from "../chatUtils";
import { ASSUMED_CONTEXT_SIZE, isKnownLimit, SUMMARY_THRESHOLD, type ContextLimit } from "../context/contextLimit";

const COMPACT_SYSTEM_PROMPT = [
  "You are summarizing an ongoing conversation so it can continue inside a smaller context window.",
  "Write a concise, faithful Markdown summary in the same language used in the conversation, under these headings, leaving out any that would be empty:",
  "## Goal\n## Constraints and preferences\n## Done so far\n## Decisions\n## Files, commands and identifiers\n## Open questions and next steps",
  "Keep exact file paths, commands, identifiers, numbers and values. Omit pleasantries and repetition. Do not invent facts or call tools.",
].join("\n");

/** What a request says in place of the messages a summary covers. */
const SUMMARY_REQUEST = "Summarize our conversation so far.";

/** Part of the context a summary leaves for the newest messages, kept word for word. */
const RECENT_SHARE = 0.4;

/**
 * The conversation as requests see it: the newest summary stands in for the
 * message it is attached to and every earlier one.
 */
export function summarizedHistory<T extends ChatHistoryMessage>(msgs: readonly T[]): { summary: string | null; messages: readonly T[]; covered: number } {
  for (let index = msgs.length - 1; index >= 0; index -= 1) {
    const summary = msgs[index]!.contextSummary?.trim();
    if (summary) return { summary, messages: msgs.slice(index + 1), covered: index + 1 };
  }
  return { summary: null, messages: msgs, covered: 0 };
}

/** A summary as request messages: asked for by the user and given by the assistant, so roles keep alternating. */
export function summaryRequestMessages(summary: string): ChatMessage[] {
  return [{ role: "user", content: SUMMARY_REQUEST }, { role: "assistant", content: summary }];
}

/**
 * Which messages to summarize so the conversation fits again: everything
 * after the previous summary except the newest turns that fit in
 * `RECENT_SHARE` of `budgetTokens`. The part kept word for word always starts
 * with a question, so a turn is never split. `null` when nothing new could
 * be summarized.
 */
export function planContextSummary(msgs: readonly ChatHistoryMessage[], budgetTokens: number): { through: number; previousSummary: string | null; messages: ChatHistoryMessage[] } | null {
  const { summary, covered } = summarizedHistory(msgs);
  const recentBudget = Math.max(64, Math.floor(budgetTokens * RECENT_SHARE));
  let keepFrom = msgs.length;
  let used = 0;
  for (let index = msgs.length - 1; index >= covered; index -= 1) {
    used += estimateTextTokens(msgs[index]!.content) + 8;
    if (used > recentBudget) break;
    if (msgs[index]!.role === "user") keepFrom = index;
  }
  if (keepFrom <= covered) return null;
  return { through: keepFrom - 1, previousSummary: summary, messages: msgs.slice(covered, keepFrom) };
}

/**
 * Within one reply the tool results pile up. When the request no longer fits,
 * the oldest results before `protectFrom` are replaced with a short note,
 * oldest first, until it fits; the calls themselves stay, so the model can
 * call a tool again for what it still needs. Returns how many were replaced.
 */
export function pruneToolResults(messages: readonly ChatMessage[], protectFrom: number, budgetTokens: number): { messages: ChatMessage[]; pruned: number } {
  const next = messages.slice();
  let total = estimateChatTokens(next);
  let pruned = 0;
  for (let index = 0; index < Math.min(protectFrom, next.length) && total > budgetTokens; index += 1) {
    const message = next[index]!;
    if (message.role !== "tool" || typeof message.content !== "string" || message.content.startsWith(PRUNED_PREFIX)) continue;
    const note = `${PRUNED_PREFIX} ${message.name ?? "tool"} returned ${message.content.length} characters, removed to fit the context window. Call the tool again if you still need it.]`;
    if (note.length >= message.content.length) continue;
    const replaced = { ...message, content: note };
    total += estimateMessageTokens(replaced) - estimateMessageTokens(message);
    next[index] = replaced;
    pruned += 1;
  }
  return { messages: next, pruned };
}

const PRUNED_PREFIX = "[Earlier tool result:";

/** Where a reply's newest tool round starts: its calls, then their results, which are never cut. */
export function latestToolRound(messages: readonly ChatMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]!.role === "assistant" && messages[index]!.tool_calls?.length) return index;
  }
  return messages.length;
}

function formatCompactionMessage(message: ChatHistoryMessage): string {
  const roleLabel = message.role === "user" ? "User" : "Assistant";
  const attachments = [
    ...(message.documents ?? []).map((doc) => normalizeDisplayPath(doc.name)),
    ...(message.images ?? []).map((image) => normalizeDisplayPath(image.name)),
  ].filter(Boolean);
  const parts: string[] = [];
  if (attachments.length > 0) parts.push(`[Attachments: ${attachments.join(", ")}]`);
  const hasRejectedTool = message.role === "assistant"
    && message.tools?.some((row) => row.status === "rejected") === true;
  if (message.content.trim()) parts.push(message.content.trim());
  if (message.role === "assistant" && message.tools?.length
    && (!message.content.trim() || hasRejectedTool)) {
    const digest = formatToolWorkDigest(message.tools);
    if (digest) parts.push(digest);
  }
  if (message.role === "assistant" && message.fileChanges?.undone) parts.push(UNDONE_FILE_CHANGES_NOTE.trim());
  const body = parts.join("\n") || "(empty)";
  return `### ${roleLabel}\n${body}`;
}

/**
 * A tool-free request that summarizes `msgs`. With `previousSummary`, the
 * messages are what followed it and the summary is updated rather than
 * written again from scratch.
 */
export function buildCompactionRequest({
  msgs,
  focus,
  config,
  engine,
  previousSummary,
  contextLimit,
}: {
  msgs: readonly ChatHistoryMessage[];
  focus?: string;
  config: AppConfig | null | undefined;
  engine?: EngineInfo;
  previousSummary?: string | null;
  /** The context the summary request may fill; assumed small when not given. */
  contextLimit?: ContextLimit;
}): { messages: ChatMessage[]; sampling: ChatSampling } {
  const limit = contextLimit ?? { size: ASSUMED_CONTEXT_SIZE, source: "assumed" as const };
  const known = isKnownLimit(limit);
  const maxContextTokens = Math.max(256, Math.floor(limit.size * SUMMARY_THRESHOLD));
  const cleanFocus = focus?.trim();
  const base = previousSummary
    ? "Update the earlier summary with the conversation that followed it, keeping what still matters."
    : "Summarize the conversation above concisely so work can continue smoothly.";
  const instruction = cleanFocus ? `${base} Focus especially on: ${cleanFocus}` : base;

  const systemMessage: ChatMessage = { role: "system", content: COMPACT_SYSTEM_PROMPT };
  const earlier = previousSummary ? `### Earlier summary\n${previousSummary}` : "";
  const reservedTokens = estimateTextTokens(COMPACT_SYSTEM_PROMPT) + estimateTextTokens(instruction) + estimateTextTokens(earlier) + 32;
  const transcriptBudget = Math.max(128, maxContextTokens - reservedTokens);

  const formatted = msgs.map(formatCompactionMessage);
  const kept: string[] = [];
  let usedTokens = 0;
  for (let index = formatted.length - 1; index >= 0; index -= 1) {
    const entry = formatted[index]!;
    const cost = estimateTextTokens(entry) + 2;
    if (kept.length > 0 && usedTokens + cost > transcriptBudget) break;
    kept.unshift(entry);
    usedTokens += cost;
  }
  const omittedCount = formatted.length - kept.length;
  const transcriptHeader = omittedCount > 0
    ? `[Note: ${omittedCount} earliest message(s) omitted to fit summary budget.]\n\n`
    : "";
  const userContent = `${earlier ? `${earlier}\n\n` : ""}${transcriptHeader}${kept.join("\n\n")}\n\n---\n${instruction}`;
  const rawMessages: ChatMessage[] = [
    systemMessage,
    { role: "user", content: userContent },
  ];
  const bounded = known ? trimChatHistory(rawMessages, maxContextTokens) : { messages: rawMessages };
  const promptTokens = estimateChatTokens(bounded.messages);
  const chatOptions = known ? capMaxTokens(config?.chat_options ?? {}, promptTokens, limit.size) : (config?.chat_options ?? {});

  const sampling: ChatSampling = {
    provider: config?.active_provider,
    provider_options: config?.provider_options?.[config.active_provider ?? "llama.cpp"],
    engine,
    max_tokens_limit: known ? Math.max(1, Math.floor(limit.size - promptTokens - 64)) : undefined,
    temperature: config?.temperature ?? CHAT_REQUEST_FALLBACKS.temperature,
    runtime_defaults: config?.runtime_defaults,
    top_p: config?.top_p ?? CHAT_REQUEST_FALLBACKS.top_p,
    top_k: config?.top_k ?? CHAT_REQUEST_FALLBACKS.top_k,
    reasoning: config?.reasoning ?? CHAT_REQUEST_FALLBACKS.reasoning,
    reasoning_effort: config?.reasoning_effort ?? CHAT_REQUEST_FALLBACKS.reasoning_effort,
    options: chatOptions,
    tools: undefined,
  };

  return { messages: bounded.messages, sampling };
}
