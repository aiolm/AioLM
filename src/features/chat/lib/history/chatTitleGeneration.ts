import * as api from "@/shared/api/index";
import { isExternalProvider, type EngineInfo } from "@/shared/api/providers";
import type { AppConfig, ChatMessage, ChatSampling } from "@/shared/api/types";
import type { ChatHistoryMessage, ChatThread } from "@/shared/api/types/conversations";
import type { JsonObject } from "@/shared/config/tuning/tuningValidation";
import { normalizeDisplayPath } from "@/shared/lib/displayPaths";
import { formatToolWorkDigest } from "../send/chatSendHelpers";
import { isGeneratedChatTitle } from "./chatThreadTitle";

export interface ChatTitleTarget {
  sessionId: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  config: AppConfig | null;
  engine?: EngineInfo;
}

export const TITLE_MAX_TOKENS = 192;
export const TITLE_TIMEOUT_MS = 20_000;
export const MAX_TITLE_LENGTH = 80;
const MAX_USER_EXCERPT = 800;
const MAX_RECENT_EXCERPT = 400;
const MAX_ASSISTANT_CONTEXT_EXCERPT = 250;
const MIN_TEXT_WITH_ATTACHMENTS = 20;

const TITLE_SYSTEM_PROMPT = [
  "You write short sidebar titles that name the topic of a chat conversation.",
  "Base the title strictly on what the user is asking or discussing, using a concise noun phrase.",
  "Do not answer the user's message, do not summarize any assistant reply, and do not invent details not stated in the input.",
  "Use the same language as the user's message.",
  "Output only the title on one plain-text line: 2 to 6 words (or 4 to 20 characters in Korean, Japanese, or Chinese).",
  "No quotes, no Markdown, no prefix such as 'Title:', and no trailing period.",
].join(" ");

const OVERRIDDEN_LLAMA_DEFAULTS = new Set([
  "temperature",
  "top_p",
  "top_k",
  "reasoning",
  "reasoning_effort",
]);

const STRIPPED_LLAMA_CHAT_OPTIONS = [
  "max_tokens",
  "n_predict",
  "max_completion_tokens",
  "stop",
  "response_format",
  "grammar",
  "json_schema",
] as const;

const WRAPPER_PAIRS: readonly (readonly [string, string])[] = [
  ["**", "**"],
  ["__", "__"],
  ['"', '"'],
  ["'", "'"],
  ["`", "`"],
  ["“", "”"],
  ["‘", "’"],
  ["「", "」"],
  ["『", "』"],
  ["《", "》"],
];

const TITLE_LABEL_PREFIX = /^(?:title|chat title|topic|subject|제목|대화 제목|タイトル|标题)\s*[:：\-–—]\s*/i;

type ChatStreamFn = (
  baseUrl: string,
  apiKey: string,
  model: string,
  messages: ChatMessage[],
  sampling: ChatSampling,
  onDelta: (delta: api.ChatDelta) => void,
  signal?: AbortSignal,
) => Promise<string>;

type GraphemeSegmenter = new (locale?: string, options?: { granularity: "grapheme" }) => {
  segment: (text: string) => Iterable<{ index: number; segment: string }>;
};

function truncateGraphemes(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  const Segmenter = (Intl as typeof Intl & { Segmenter?: GraphemeSegmenter }).Segmenter;
  if (typeof Segmenter !== "function") return text.slice(0, maxLength);
  let count = 0;
  let end = 0;
  for (const { index, segment } of new Segmenter(undefined, { granularity: "grapheme" }).segment(text)) {
    if (count >= maxLength) return text.slice(0, end);
    count += 1;
    end = index + segment.length;
  }
  return text;
}

export function stripThinkBlocks(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/i, "");
}

function hasUnclosedThinkTag(text: string): boolean {
  const lower = text.toLowerCase();
  const lastOpen = lower.lastIndexOf("<think>");
  if (lastOpen === -1) return false;
  return lower.indexOf("</think>", lastOpen) === -1;
}

function unwrapOuterDecorations(text: string): string {
  let current = text.trim();
  let changed = true;
  while (changed) {
    changed = false;
    const withoutMd = current.replace(/^#{1,6}\s+/, "").replace(/^[-*•]\s+/, "").trim();
    if (withoutMd !== current) {
      current = withoutMd;
      changed = true;
    }
    const withoutLabel = current.replace(TITLE_LABEL_PREFIX, "").trim();
    if (withoutLabel !== current) {
      current = withoutLabel;
      changed = true;
    }
    for (const [open, close] of WRAPPER_PAIRS) {
      if (current.length > open.length + close.length && current.startsWith(open) && current.endsWith(close)) {
        const inner = current.slice(open.length, current.length - close.length).trim();
        if (inner) {
          current = inner;
          changed = true;
          break;
        }
      }
    }
    const withoutTrailing = current.replace(/[.。:：]+$/, "").trim();
    if (withoutTrailing !== current) {
      current = withoutTrailing;
      changed = true;
    }
  }
  return current;
}

export function sanitizeGeneratedTitle(raw: string): string | null {
  const stripped = stripThinkBlocks(raw);
  for (const rawLine of stripped.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const cleaned = unwrapOuterDecorations(line)
      .replace(/\s+/g, " ")
      .trim();
    if (!cleaned) continue;

    const bounded = truncateGraphemes(cleaned, MAX_TITLE_LENGTH).trim();
    if (bounded && !/^new conversation$/i.test(bounded)) return bounded;
  }
  return null;
}

function escapeBoundaryTags(text: string): string {
  return text.replace(/<\/(user_messages|reply_context)>/gi, "<\\/$1>");
}

function clipExcerpt(text: string, maxChars: number, keepTail: boolean): string {
  if (text.length <= maxChars) return text;
  if (!keepTail) return `${text.slice(0, maxChars).trimEnd()}…`;
  const separator = "\n…\n";
  const budget = Math.max(0, maxChars - separator.length);
  const headChars = Math.max(1, Math.floor(budget * 0.65));
  const tailChars = Math.max(1, budget - headChars);
  const head = text.slice(0, headChars).trimEnd();
  const tail = text.slice(-tailChars).trimStart();
  return `${head}${separator}${tail}`;
}

function formatMessageExcerpt(message: ChatHistoryMessage, maxChars: number, keepTail: boolean): string {
  const attachments = [
    ...(message.documents ?? []).map((doc) => normalizeDisplayPath(doc.name)),
    ...(message.images ?? []).map((image) => normalizeDisplayPath(image.name)),
  ].filter(Boolean);
  const parts: string[] = [];
  if (attachments.length > 0) parts.push(`[Attachments: ${attachments.join(", ")}]`);
  const trimmed = message.content.trim();
  if (trimmed) {
    parts.push(trimmed);
  } else if (message.role === "assistant" && message.tools?.length) {
    const digest = formatToolWorkDigest(message.tools);
    if (digest) parts.push(digest);
  }
  const combined = parts.join("\n").trim();
  if (!combined) return "";
  return escapeBoundaryTags(clipExcerpt(combined, maxChars, keepTail));
}

export function buildTitleMessages(msgs: readonly ChatHistoryMessage[]): ChatMessage[] | null {
  const usableUsers: Array<{ message: ChatHistoryMessage; textLength: number; hasAttachments: boolean }> = [];

  for (const message of msgs) {
    if (message.role !== "user") continue;
    const textLength = message.content.trim().length;
    const hasAttachments = (message.documents?.some((doc) => !!normalizeDisplayPath(doc.name)) ?? false)
      || (message.images?.some((image) => !!normalizeDisplayPath(image.name)) ?? false);
    if (textLength > 0 || hasAttachments) {
      usableUsers.push({ message, textLength, hasAttachments });
    }
  }

  const selectedUsers = usableUsers.length <= 3
    ? usableUsers
    : [usableUsers[0]!, usableUsers[usableUsers.length - 2]!, usableUsers[usableUsers.length - 1]!];

  const userExcerpts = selectedUsers
    .map((entry, idx) => formatMessageExcerpt(entry.message, idx === 0 ? MAX_USER_EXCERPT : MAX_RECENT_EXCERPT, true))
    .filter(Boolean);

  const hasUserAttachments = selectedUsers.some((entry) => entry.hasAttachments);
  const totalUserTextLength = selectedUsers.reduce((sum, entry) => sum + entry.textLength, 0);
  const includeAssistantContext = selectedUsers.length === 0
    || (hasUserAttachments && totalUserTextLength < MIN_TEXT_WITH_ATTACHMENTS);

  let assistantExcerpt = "";
  if (includeAssistantContext) {
    for (const message of msgs) {
      if (message.role === "assistant" && !message.failed) {
        const excerpt = formatMessageExcerpt(message, MAX_ASSISTANT_CONTEXT_EXCERPT, false);
        if (excerpt) {
          assistantExcerpt = excerpt;
          break;
        }
      }
    }
  }

  if (userExcerpts.length === 0 && !assistantExcerpt) return null;

  const blocks: string[] = [];
  if (userExcerpts.length > 0) {
    blocks.push(`<user_messages>\n${userExcerpts.join("\n\n")}\n</user_messages>`);
  }
  if (assistantExcerpt) {
    blocks.push(`<reply_context>\n${assistantExcerpt}\n</reply_context>`);
  }
  const cue = assistantExcerpt
    ? "Write only a short topic title (a noun phrase, not an answer or summary) naming the subject of the user's request above. Use <reply_context> only to identify unnamed attachments or references:"
    : "Write only a short topic title (a noun phrase, not an answer or summary) for the user's request above:";

  return [
    { role: "system", content: TITLE_SYSTEM_PROMPT },
    { role: "user", content: `${blocks.join("\n\n")}\n\n${cue}` },
  ];
}

export function buildTitleRequest({
  msgs,
  config,
  engine,
}: {
  msgs: readonly ChatHistoryMessage[];
  config: AppConfig | null | undefined;
  engine?: EngineInfo;
}): { messages: ChatMessage[]; sampling: ChatSampling } | null {
  const messages = buildTitleMessages(msgs);
  if (!messages) return null;

  const provider = engine?.provider ?? config?.active_provider ?? "llama.cpp";
  if (provider === "llama.cpp") {
    const chatOptions: JsonObject = { ...(config?.chat_options ?? {}) };
    for (const key of STRIPPED_LLAMA_CHAT_OPTIONS) delete chatOptions[key];
    chatOptions.max_tokens = TITLE_MAX_TOKENS;

    const runtimeDefaults = config?.runtime_defaults?.filter((key) => !OVERRIDDEN_LLAMA_DEFAULTS.has(key));
    return {
      messages,
      sampling: {
        provider,
        engine,
        runtime_defaults: runtimeDefaults,
        temperature: 0.1,
        top_p: 0.85,
        top_k: 40,
        reasoning: "off",
        reasoning_effort: "none",
        options: chatOptions,
        tools: undefined,
      },
    };
  }

  // Only pass custom provider_options when request keys are statically known or declared by the engine,
  // avoiding runtime option schema errors on unprobed external providers.
  const canCustomizeProviderOptions = !isExternalProvider(provider) || engine?.request_option_keys !== undefined;
  const existingProviderOptions = config?.provider_options?.[provider];
  const providerOptions = canCustomizeProviderOptions
    ? { ...(existingProviderOptions ?? {}), temperature: 0.1, max_tokens: TITLE_MAX_TOKENS }
    : existingProviderOptions;

  return {
    messages,
    sampling: {
      provider,
      provider_options: providerOptions,
      engine,
      max_tokens_limit: TITLE_MAX_TOKENS,
      temperature: 0.1,
      top_p: 0.85,
      top_k: 40,
      tools: undefined,
    },
  };
}

export function shouldAutoTitleThread(thread: ChatThread, messages: readonly ChatHistoryMessage[]): boolean {
  if (thread.titleSource === "user" || thread.titleSource === "auto") return false;
  if (!isGeneratedChatTitle(thread.title) && thread.titleSource !== "fallback") return false;
  if (!messages.some((message) => message.role === "user")) return false;

  let completedReplies = 0;
  for (const message of messages) {
    if (message.role === "assistant" && !message.failed && !message.interrupted) {
      completedReplies += 1;
    }
  }
  return completedReplies === 1;
}

/** Title generation reached its time limit. Kept apart from a user cancellation, which stays an `AbortError`. */
export class ChatTitleTimeoutError extends Error {
  constructor() {
    super("chat title generation timed out");
    this.name = "ChatTitleTimeoutError";
  }
}

export async function generateChatTitle({
  target,
  msgs,
  signal,
  stream = api.chatStream,
  timeoutMs = TITLE_TIMEOUT_MS,
  onRequestStart,
  onFirstToken,
}: {
  target: ChatTitleTarget;
  msgs: readonly ChatHistoryMessage[];
  signal?: AbortSignal;
  stream?: ChatStreamFn;
  timeoutMs?: number;
  onRequestStart?: () => void;
  onFirstToken?: () => void;
}): Promise<string | null> {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  const request = buildTitleRequest({ msgs, config: target.config, engine: target.engine });
  if (!request) return null;

  onRequestStart?.();
  const controller = new AbortController();
  let timedOut = false;
  let earlyStopped = false;
  let firstTokenReported = false;
  let accumulated = "";

  const onExternalAbort = () => controller.abort();
  signal?.addEventListener("abort", onExternalAbort, { once: true });
  const timeoutId = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onDelta = (delta: api.ChatDelta) => {
    if (!delta.content || controller.signal.aborted) return;
    if (!firstTokenReported) {
      firstTokenReported = true;
      onFirstToken?.();
    }
    accumulated += delta.content;
    if (hasUnclosedThinkTag(accumulated)) return;
    const stripped = stripThinkBlocks(accumulated);
    const lastNewline = stripped.lastIndexOf("\n");
    const completedLines = lastNewline === -1 ? "" : stripped.slice(0, lastNewline);
    const hasCompletedTitleLine = completedLines.length > 0 && sanitizeGeneratedTitle(completedLines) !== null;
    const exceedsDoubleCap = stripped.trim().length >= MAX_TITLE_LENGTH * 2 && sanitizeGeneratedTitle(accumulated) !== null;
    if (hasCompletedTitleLine || exceedsDoubleCap) {
      earlyStopped = true;
      controller.abort();
    }
  };

  try {
    const full = await stream(
      target.baseUrl,
      target.apiKey,
      target.model,
      request.messages,
      request.sampling,
      onDelta,
      controller.signal,
    );
    if (timedOut && !signal?.aborted) throw new ChatTitleTimeoutError();
    return sanitizeGeneratedTitle(full || accumulated);
  } catch (caught) {
    // A deadline hit is a failure of its own, never reported as a cancellation.
    if (timedOut && !signal?.aborted) throw new ChatTitleTimeoutError();
    if (earlyStopped && !signal?.aborted && !timedOut) {
      return sanitizeGeneratedTitle(accumulated);
    }
    throw caught;
  } finally {
    globalThis.clearTimeout(timeoutId);
    signal?.removeEventListener("abort", onExternalAbort);
  }
}
