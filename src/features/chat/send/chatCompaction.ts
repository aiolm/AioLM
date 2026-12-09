import type { ChatHistoryMessage } from "../../../shared/api/conversationTypes";
import type { EngineInfo } from "../../../shared/api/providers";
import type { AppConfig, ChatMessage, ChatSampling } from "../../../shared/api/types";
import { CHAT_REQUEST_FALLBACKS } from "../../../shared/config/chatRequestFallbacks";
import { normalizeDisplayPath } from "../../../shared/lib/displayPaths";
import { capMaxTokens, estimateChatTokens, estimateTextTokens, trimChatHistory } from "../chatUtils";
import { chatContextBudget } from "../context/providerChatContext";

const COMPACT_SYSTEM_PROMPT = [
  "You are summarizing an ongoing conversation so it can continue inside a smaller context window.",
  "Produce a concise, faithful Markdown summary in the same language used in the conversation.",
  "Preserve: user goals, decisions and agreements, constraints/preferences, verified file paths/commands/identifiers/values, and pending next steps or open questions.",
  "Omit pleasantries and redundant repetition. Do not invent facts or call tools.",
].join(" ");

function formatCompactionMessage(message: ChatHistoryMessage): string {
  const roleLabel = message.role === "user" ? "User" : "Assistant";
  const attachments = [
    ...(message.documents ?? []).map((doc) => normalizeDisplayPath(doc.name)),
    ...(message.images ?? []).map((image) => normalizeDisplayPath(image.name)),
  ].filter(Boolean);
  const parts: string[] = [];
  if (attachments.length > 0) parts.push(`[Attachments: ${attachments.join(", ")}]`);
  if (message.content.trim()) parts.push(message.content.trim());
  const body = parts.join("\n") || "(empty)";
  return `### ${roleLabel}\n${body}`;
}

export function buildCompactionRequest({
  msgs,
  focus,
  config,
  engine,
}: {
  msgs: readonly ChatHistoryMessage[];
  focus?: string;
  config: AppConfig | null | undefined;
  engine?: EngineInfo;
}): { messages: ChatMessage[]; sampling: ChatSampling } {
  const { contextSize, runtimeContext } = chatContextBudget(config ?? null);
  const maxContextTokens = Math.max(256, Math.floor(contextSize * 0.75));
  const cleanFocus = focus?.trim();
  const instruction = cleanFocus
    ? `Summarize the conversation above. Focus especially on: ${cleanFocus}`
    : "Summarize the conversation above concisely so work can continue smoothly.";

  const systemMessage: ChatMessage = { role: "system", content: COMPACT_SYSTEM_PROMPT };
  const reservedTokens = estimateTextTokens(COMPACT_SYSTEM_PROMPT) + estimateTextTokens(instruction) + 32;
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
  const userContent = `${transcriptHeader}${kept.join("\n\n")}\n\n---\n${instruction}`;
  const rawMessages: ChatMessage[] = [
    systemMessage,
    { role: "user", content: userContent },
  ];
  const bounded = runtimeContext ? { messages: rawMessages } : trimChatHistory(rawMessages, maxContextTokens);
  const promptTokens = estimateChatTokens(bounded.messages);
  const chatOptions = runtimeContext ? (config?.chat_options ?? {}) : capMaxTokens(config?.chat_options ?? {}, promptTokens, contextSize);

  const sampling: ChatSampling = {
    provider: config?.active_provider,
    provider_options: config?.provider_options?.[config.active_provider ?? "llama.cpp"],
    engine,
    max_tokens_limit: runtimeContext ? undefined : Math.max(1, Math.floor(contextSize - promptTokens - 64)),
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
