import type { ChatMessage } from "@/shared/api/types";
import type { ChatHistoryMessage } from "@/shared/api/types/conversations";
import type { DocumentAttachment, ImageAttachment } from "@/shared/api/types/media";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import { translate } from "@/shared/i18n/i18nUnified";
import { chatPersonalizationText } from "../../copy/chatPersonalizationCopy";
import { CHAT_REQUEST_FALLBACKS } from "./chatRequestFallbacks";
import { buildMultimodalContent, capMaxTokens, estimateChatTokens, estimateMessageTokens, trimChatHistory } from "../chatUtils";
import { buildPersonalizedSystemPrompt, hasPersonalization, prepareTurnPersonalization, SKILL_TOOL_NAME, skillToolDefinition } from "../context/chatPersonalization";
import { prepareChatAttachments } from "../composer/mediaPreprocessing";
import { retrieveDocumentContext } from "./chatSendHelpers";
import { convertHistoryMessage, type HistoryConversionCache } from "../history/chatHistoryConversion";
import { chatContextBudget } from "../context/providerChatContext";
import { withToolAvailability } from "../context/toolAvailability";
import type { ChatTurnSnapshot } from "./chatSendOptions";
import type { FailedRequest } from "./chatSendTypes";

export async function prepareTurnMedia(turn: ChatTurnSnapshot, images: ImageAttachment[], signal: AbortSignal) {
  if (images.length && (turn.engine || turn.mediaPreprocessing)) {
    images = await prepareChatAttachments(images, turn.engine?.modalities ?? {
      text: true, image: !!turn.config?.mmproj, audio: false, video: false,
    }, turn.mediaPreprocessing ?? { videoFrames: false }, signal);
    signal.throwIfAborted();
  }
  return images;
}

/** Retry uses the accepted turn's frozen instructions, never rereading local files. */
export async function prepareTurnSkills(turn: ChatTurnSnapshot, skillIds: string[], retry: boolean, failed: FailedRequest | null, signal: AbortSignal, locale: Locale, autoSkills = true) {
  const frozen = retry && failed;
  turn.personalization = frozen ? failed.personalization ?? null : await prepareTurnPersonalization(skillIds, signal,
    (key, vars) => chatPersonalizationText(locale, key, vars), turn.threadId);
  signal.throwIfAborted();
  // With automatic skills off, or on runtimes without tool calls, the model is
  // not shown the catalog; skills chosen via /skills still apply to the turn.
  if (!frozen && turn.personalization) {
    const offered = autoSkills && turn.engine?.tools_auto !== false;
    turn.personalization = { ...turn.personalization, catalog: offered ? turn.personalization.catalog : [], autoSkillsOffered: offered };
  } else if (turn.personalization && turn.engine?.tools_auto === false) {
    turn.personalization = { ...turn.personalization, catalog: [], autoSkillsOffered: false };
  }
  if (turn.personalization?.catalog.length && !turn.toolEntries.has(SKILL_TOOL_NAME)) turn.tools = [...turn.tools, skillToolDefinition()];
}

export function retrieveTurnDocuments(turn: ChatTurnSnapshot, documents: DocumentAttachment[], text: string, signal: AbortSignal) {
  const target = turn.embeddingTarget ?? (turn.engine?.provider && turn.engine.provider !== 'llama.cpp'
    ? { model: turn.engine.embedding_model ?? '', baseUrl: turn.baseUrl, apiKey: turn.apiKey, namespace: turn.engine.embedding_namespace ?? '' }
    : { model: turn.model, baseUrl: turn.baseUrl, apiKey: turn.apiKey, namespace: `llama.cpp:${turn.model}` });
  return retrieveDocumentContext(documents, text, target.model, target.apiKey, target.baseUrl, target.namespace, signal);
}

/**
 * What the desktop app offers the model this turn, when it matters: a turn
 * with built-in tools or skills, which only the desktop app has. A plain chat
 * keeps its prompt as it was, and runtimes without tool calls get no note.
 */
function turnTools(turn: ChatTurnSnapshot) {
  if (turn.engine?.tools_auto === false) return null;
  const skills = !!(turn.personalization?.catalog.length || turn.personalization?.invoked.length);
  if (!turn.fileTools && !turn.webTools && !skills) return null;
  return { fileTools: turn.fileTools, webTools: turn.webTools, skills };
}

export function buildTurnRequest({ turn, text, images, documentContext, suppliedHistory, msgs, cache, toolFollowup, locale }: {
  turn: ChatTurnSnapshot;
  text: string;
  images: ImageAttachment[];
  documentContext: string | null;
  suppliedHistory: ChatMessage[] | undefined;
  msgs: ChatHistoryMessage[];
  cache: HistoryConversionCache;
  toolFollowup: boolean;
  locale: Locale;
}) {
  const requestConfig = turn.config;
  const requestContent = `${text}${documentContext ?? ""}`;
  const userMessage: ChatMessage = {
    role: "user",
    content: images.length ? buildMultimodalContent(requestContent, images, turn.mediaBeforeText) : requestContent,
  };
  // Supplied history already carries this turn's frozen system prompt.
  const systemMessage: ChatMessage | undefined = suppliedHistory === undefined
    ? { role: "system", content: withToolAvailability(buildPersonalizedSystemPrompt(turn.systemPrompt, turn.personalization), turnTools(turn)) }
    : undefined;
  const rawHistory = suppliedHistory ?? [
    ...(systemMessage?.content ? [systemMessage] : []),
    ...msgs.map(message => convertHistoryMessage(cache, message, turn.mediaBeforeText)), userMessage,
  ];
  const { contextSize, runtimeContext } = chatContextBudget(requestConfig);
  const maxContextTokens = Math.max(1, Math.floor(contextSize * 0.75));
  if (systemMessage && !runtimeContext && hasPersonalization(turn.personalization)) {
    const systemTokens = estimateMessageTokens(systemMessage);
    if (systemTokens > maxContextTokens - 32) throw new Error(chatPersonalizationText(locale, "contextTooLarge", { tokens: systemTokens, budget: maxContextTokens }));
  }
  // Runtime context sizing supersedes the old manual token limit.
  const bounded = toolFollowup || runtimeContext ? { messages: rawHistory, trimmed: false } : trimChatHistory(rawHistory, maxContextTokens);
  const promptTokens = estimateChatTokens(bounded.messages);
  const chatOptions = runtimeContext ? (requestConfig?.chat_options ?? {}) : capMaxTokens(requestConfig?.chat_options ?? {}, promptTokens, contextSize);
  const warnings = [
    bounded.trimmed ? translate(locale, "chat.historyTrimmed") : null,
  ].filter((warning): warning is string => warning !== null);
  const sampling = {
    provider: requestConfig?.active_provider,
    provider_options: requestConfig?.provider_options?.[requestConfig.active_provider ?? 'llama.cpp'],
    engine: turn.engine,
    max_tokens_limit: runtimeContext ? undefined : Math.max(1, Math.floor(contextSize - promptTokens - 64)),
    temperature: requestConfig?.temperature ?? CHAT_REQUEST_FALLBACKS.temperature,
    runtime_defaults: requestConfig?.runtime_defaults,
    top_p: requestConfig?.top_p ?? CHAT_REQUEST_FALLBACKS.top_p,
    top_k: requestConfig?.top_k ?? CHAT_REQUEST_FALLBACKS.top_k,
    reasoning: requestConfig?.reasoning ?? CHAT_REQUEST_FALLBACKS.reasoning,
    reasoning_effort: requestConfig?.reasoning_effort ?? CHAT_REQUEST_FALLBACKS.reasoning_effort,
    options: chatOptions,
    tools: turn.tools,
  };
  // Instruction and skill warnings stay separate so the composer can let the
  // user dismiss them; the other warnings describe this turn only. Skill
  // warnings matter only when the turn offers or invokes skills, so a turn
  // with automatic skills off and none chosen stays quiet about them.
  const personalization = turn.personalization;
  const usesSkills = !!(personalization?.autoSkillsOffered || personalization?.catalog.length || personalization?.invoked.length);
  const personalizationWarnings = [
    ...personalization?.warnings ?? [],
    ...(usesSkills ? personalization?.skillWarnings ?? [] : []),
  ];
  return { bounded, runtimeContext, maxContextTokens, warnings, personalizationWarnings, sampling };
}
