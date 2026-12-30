import type { ChatMessage, ChatSampling } from "@/shared/api/types";
import type { ChatHistoryMessage } from "@/shared/api/types/conversations";
import type { DocumentAttachment, ImageAttachment } from "@/shared/api/types/media";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import { translate } from "@/shared/i18n/i18nUnified";
import { chatPersonalizationText } from "../../copy/chatPersonalizationCopy";
import { CHAT_REQUEST_FALLBACKS } from "./chatRequestFallbacks";
import { buildMultimodalContent, capMaxTokens, estimateChatTokens, estimateMessageTokens, estimateRequestTokens, estimateToolDefinitionsTokens, trimChatHistory } from "../chatUtils";
import { buildPersonalizedSystemPrompt, hasPersonalization, prepareTurnPersonalization, SKILL_TOOL_NAME, skillToolDefinition } from "../context/chatPersonalization";
import { prepareChatAttachments } from "../composer/mediaPreprocessing";
import { retrieveDocumentContext } from "./chatSendHelpers";
import { convertHistoryMessage, type HistoryConversionCache } from "../history/chatHistoryConversion";
import { ASSUMED_CONTEXT_SIZE, isKnownLimit, SUMMARY_THRESHOLD, type ContextLimit } from "../context/contextLimit";
import { calibratedScale, MAX_SCALE, measuredContext, withoutContextCount } from "../context/contextUsage";
import { buildCompactionRequest, planContextSummary, summarizedHistory, summaryRequestMessages } from "./chatCompaction";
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
export async function prepareTurnSkills(turn: ChatTurnSnapshot, skillIds: string[], retry: boolean, failed: FailedRequest | null, signal: AbortSignal, locale: Locale, autoSkills = false) {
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
  return { fileTools: turn.fileTools, webTools: turn.webTools, webSearch: turn.webSearch, skills };
}

type ChatStream = (baseUrl: string, apiKey: string, model: string, messages: ChatMessage[], sampling: ChatSampling, onDelta: () => void, signal?: AbortSignal) => Promise<string>;

/**
 * Asks the model to summarize the messages that no longer fit, so the turn
 * can send the summary in their place. The newest turns stay word for word;
 * an earlier summary is updated rather than written again. `null` when there
 * is nothing new to summarize.
 */
export async function summarizeTurnHistory({ turn, msgs, maxContextTokens, signal, stream }: {
  turn: ChatTurnSnapshot;
  msgs: readonly ChatHistoryMessage[];
  maxContextTokens: number;
  signal: AbortSignal;
  stream: ChatStream;
}): Promise<{ through: number; summary: string } | null> {
  const plan = planContextSummary(msgs, maxContextTokens);
  if (!plan) return null;
  const { messages, sampling } = buildCompactionRequest({ msgs: plan.messages, previousSummary: plan.previousSummary, config: turn.config, engine: turn.engine, contextLimit: turn.contextLimit });
  const summary = (await stream(turn.baseUrl, turn.apiKey, turn.model, messages, sampling, () => undefined, signal)).trim();
  if (!summary) throw new Error("the model returned an empty summary");
  return { through: plan.through, summary };
}

/**
 * The conversation with `summary` attached to the message at `through`. The
 * replies after it were counted with what the summary now replaces, so their
 * counts no longer say what the conversation fills and are dropped.
 */
export function withContextSummary<T extends ChatHistoryMessage>(msgs: readonly T[], through: number, summary: string): T[] {
  return msgs.map((message, index) => index === through
    ? { ...message, contextSummary: summary }
    : index > through && message.metrics ? { ...message, metrics: withoutContextCount(message.metrics) } : message);
}

/** Cuts the oldest messages after `head`, which always goes: the system prompt and the summary standing in for what came before. */
function trimAfter(head: ChatMessage[], rest: ChatMessage[], budget: number) {
  const tail = trimChatHistory(rest, budget - estimateChatTokens(head));
  return { messages: [...head, ...tail.messages], trimmed: tail.trimmed };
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
  // A summary stands in for the messages it covers; they stay shown, not sent.
  const { summary, messages: recent } = summarizedHistory(msgs);
  const convertedRecent = recent.map(message => convertHistoryMessage(cache, message, turn.mediaBeforeText));
  const head = [
    ...(systemMessage?.content ? [systemMessage] : []),
    ...(summary ? summaryRequestMessages(summary) : []),
  ];
  const rawHistory = suppliedHistory ?? [...head, ...convertedRecent, userMessage];
  const limit: ContextLimit = turn.contextLimit ?? { size: ASSUMED_CONTEXT_SIZE, source: "assumed" };
  const known = isKnownLimit(limit);
  const maxContextTokens = Math.max(1, Math.floor(limit.size * SUMMARY_THRESHOLD));
  const calibrated = calibratedScale(msgs, turn.model);
  const scale = calibrated ?? 1;
  if (systemMessage && known && hasPersonalization(turn.personalization)) {
    const systemTokens = Math.ceil(estimateMessageTokens(systemMessage) * scale);
    if (systemTokens > maxContextTokens - 32) throw new Error(chatPersonalizationText(locale, "contextTooLarge", { tokens: systemTokens, budget: maxContextTokens }));
  }
  const requestTools = toolFollowup && turn.toolsDisabledForWrapup
    ? []
    : turn.tools;
  const toolsTokens = estimateToolDefinitionsTokens(requestTools);
  // The request's estimate, scaled by how the engine counted this
  // conversation's newest reply against its estimate. When a legacy or
  // unusually large engine count has no trusted scale ratio, fall back to
  // the last engine count plus estimated newer messages instead of dropping it.
  const estimated = Math.max(1, estimateRequestTokens(rawHistory, requestTools));
  let projected: number;
  if (calibrated !== null) {
    projected = Math.ceil(estimated * calibrated);
  } else if (!toolFollowup && suppliedHistory === undefined) {
    const measured = measuredContext(msgs);
    if (measured !== null && (!measured.model || measured.model === turn.model)) {
      const measuredFirst = msgs[measured.index]?.metrics?.requests?.[0] ?? msgs[measured.index]?.metrics;
      const added = estimateChatTokens([
        ...msgs.slice(measured.index + 1).map(message => convertHistoryMessage(cache, message, turn.mediaBeforeText)),
        userMessage,
      ]);
      const measuredProjected = measured.tokens + added;
      if (measuredFirst?.promptEstimate === undefined) {
        projected = measuredProjected;
      } else if (
        measuredFirst.promptEstimate > 0
        && measuredFirst.contextTokens !== undefined
        && measuredFirst.contextTokens / measuredFirst.promptEstimate > MAX_SCALE
      ) {
        projected = Math.max(estimated, measuredProjected);
      } else {
        projected = estimated;
      }
    } else {
      projected = estimated;
    }
  } else {
    projected = estimated;
  }
  const budgetScale = calibrated ?? (projected > estimated ? projected / estimated : 1);
  const messageBudget = Math.max(64, maxContextTokens / budgetScale - toolsTokens);
  const needsSummary = !toolFollowup && suppliedHistory === undefined && projected > maxContextTokens;
  // Only a known size cuts the history, and only when projected tokens exceed
  // the threshold; an assumed one may be far too small.
  const bounded = toolFollowup || !known || projected <= maxContextTokens
    ? { messages: rawHistory, trimmed: false }
    : suppliedHistory === undefined && summary ? trimAfter(head, [...convertedRecent, userMessage], messageBudget)
    : trimChatHistory(rawHistory, messageBudget);
  const promptTokens = bounded.trimmed ? Math.ceil(estimateRequestTokens(bounded.messages, requestTools) * budgetScale) : projected;
  const chatOptions = known ? capMaxTokens(requestConfig?.chat_options ?? {}, promptTokens, limit.size) : (requestConfig?.chat_options ?? {});
  const warnings = [
    bounded.trimmed ? translate(locale, "chat.historyTrimmed") : null,
  ].filter((warning): warning is string => warning !== null);
  const sampling = {
    provider: requestConfig?.active_provider,
    provider_options: requestConfig?.provider_options?.[requestConfig.active_provider ?? 'llama.cpp'],
    engine: turn.engine,
    max_tokens_limit: known ? Math.max(1, Math.floor(limit.size - promptTokens - 64)) : undefined,
    temperature: requestConfig?.temperature ?? CHAT_REQUEST_FALLBACKS.temperature,
    runtime_defaults: requestConfig?.runtime_defaults,
    top_p: requestConfig?.top_p ?? CHAT_REQUEST_FALLBACKS.top_p,
    top_k: requestConfig?.top_k ?? CHAT_REQUEST_FALLBACKS.top_k,
    reasoning: requestConfig?.reasoning ?? CHAT_REQUEST_FALLBACKS.reasoning,
    reasoning_effort: requestConfig?.reasoning_effort ?? CHAT_REQUEST_FALLBACKS.reasoning_effort,
    options: chatOptions,
    tools: requestTools,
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
  return { bounded, limit, maxContextTokens, projected, scale, toolsTokens, messageBudget, needsSummary, warnings, personalizationWarnings, sampling };
}
