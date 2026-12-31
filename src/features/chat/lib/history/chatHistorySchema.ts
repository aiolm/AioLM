import type { ChatCitation, DocumentAttachment, ImageAttachment } from "@/shared/api/types/media.ts";
import type { ChatContentPart, ChatMessage as ChatRequestMessage } from "@/shared/api/types.ts";
import type { ChatFileChanges, ChatHistoryMessage, ChatRetryTool, ChatRetrySnapshot, ChatThread, ChatThreadTitleSource, ChatToolActivity, ChatToolActivityStatus, ChatToolLink, ChatWorkspace } from "@/shared/api/types/conversations.ts";
import { sanitizeResponseMetrics } from "@/shared/lib/metrics.ts";
import { copyMediaPreparation, validMediaPreparation } from '../composer/mediaPreparationHistory.ts';
import { validMessageTime } from '../message/messageTime.ts';

const LOCAL_IMAGE_LIMIT = 512 * 1024;
const LOCAL_DOCUMENT_LIMIT = 64 * 1024;
const PERSISTED_TEXT_LIMIT = 16 * 1024;
const PERSISTED_REASONING_LIMIT = 16 * 1024;
const PERSISTED_MESSAGES_LIMIT = 100;
const PERSISTED_THREADS_LIMIT = 100;
const PERSISTED_SESSION_ID_LIMIT = 128;
const PERSISTED_RAW_LIMIT = 4 * 1024 * 1024;

/**
 * The limits above keep the browser build inside localStorage. The desktop app
 * writes each conversation to its own file, so it keeps answers, reasoning,
 * messages, attachments and conversations whole.
 */
interface PersistLimits { text: number; reasoning: number; messages: number; attachments: number; document: number; citations: number }
const BROWSER_PERSIST_LIMITS: PersistLimits = {
  text: PERSISTED_TEXT_LIMIT, reasoning: PERSISTED_REASONING_LIMIT, messages: PERSISTED_MESSAGES_LIMIT,
  attachments: 4, document: LOCAL_DOCUMENT_LIMIT, citations: 64,
};
const NATIVE_PERSIST_LIMITS: PersistLimits = {
  text: Infinity, reasoning: Infinity, messages: Infinity, attachments: Infinity, document: Infinity, citations: Infinity,
};
const persistLimits = (nativeRuntime: boolean) => nativeRuntime ? NATIVE_PERSIST_LIMITS : BROWSER_PERSIST_LIMITS;

/** Tool rows keep the start of each result; the model never reads them back. */
const TOOL_OUTPUT_LIMIT = 8 * 1024;
const TOOL_ACTIVITY_LIMIT = 100;
const TOOL_SOURCES = new Set<string>(["builtin", "web", "mcp", "skill"]);
const TOOL_STATUSES = new Set<string>(["running", "waiting", "done", "failed", "rejected", "cancelled"]);

const shortText = (value: unknown, limit: number): string | undefined =>
  typeof value === "string" && value ? value.slice(0, limit) : undefined;

const shortStrings = (value: unknown, count: number, limit: number): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && !!item).slice(0, count).map(item => item.slice(0, limit)) : [];

function toolLinks(value: unknown): ChatToolLink[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((link): ChatToolLink[] => isRecord(link) && typeof link.url === "string" && /^https?:\/\//i.test(link.url)
    ? [{ url: link.url.slice(0, 2048), title: typeof link.title === "string" && link.title ? link.title.slice(0, 512) : link.url.slice(0, 512) }]
    : []).slice(0, 50);
}

/**
 * Saved tool rows, with anything unreadable dropped. A row still running or
 * waiting when the conversation was saved can no longer finish, so it reads
 * as stopped.
 */
export function sanitizeToolActivities(value: unknown, reasoningLimit = Infinity): ChatToolActivity[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const rows = value.slice(0, TOOL_ACTIVITY_LIMIT).flatMap((item): ChatToolActivity[] => {
    if (!isRecord(item)) return [];
    const { id, name, source, summary, status } = item;
    if (typeof id !== "string" || typeof name !== "string" || typeof summary !== "string") return [];
    if (typeof source !== "string" || !TOOL_SOURCES.has(source) || typeof status !== "string" || !TOOL_STATUSES.has(status)) return [];
    const settled = (status === "running" || status === "waiting" ? "cancelled" : status) as ChatToolActivityStatus;
    const row: ChatToolActivity = {
      id: id.slice(0, 256), name: name.slice(0, 256), source: source as ChatToolActivity["source"], summary: summary.slice(0, 2048), status: settled,
    };
    if (typeof item.startedAt === "number" && Number.isFinite(item.startedAt)) row.startedAt = item.startedAt;
    if (typeof item.durationMs === "number" && Number.isFinite(item.durationMs) && item.durationMs >= 0) row.durationMs = item.durationMs;
    if (typeof item.exitCode === "number" && Number.isInteger(item.exitCode)) row.exitCode = item.exitCode;
    const output = shortText(item.output, TOOL_OUTPUT_LIMIT);
    if (output) row.output = output;
    const error = shortText(item.error, 2048);
    if (error) row.error = error;
    const note = shortText(item.note, TOOL_OUTPUT_LIMIT);
    if (note) row.note = note;
    const reasoning = shortText(item.reasoning, reasoningLimit);
    if (reasoning) row.reasoning = reasoning;
    const files = shortStrings(item.files, 50, 4096);
    if (files.length) row.files = files;
    const links = toolLinks(item.links);
    if (links.length) row.links = links;
    return [row];
  });
  return rows.length ? rows : undefined;
}

function sanitizeSessionId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, PERSISTED_SESSION_ID_LIMIT) : undefined;
}

function validImage(value: unknown): value is ImageAttachment {
  if (value === null || typeof value !== "object") return false;
  const image = value as Partial<ImageAttachment>;
  return typeof image.name === "string" && typeof image.dataUrl === "string"
    && (image.kind === undefined || ['image', 'audio', 'video'].includes(image.kind))
    && (image.ref === undefined || /^[a-f0-9]{64}\.(?:png|jpe?g|webp|wav|mp3|flac|mp4|webm)$/.test(image.ref))
    && (image.preparation === undefined || validMediaPreparation(image.preparation, image));
}

function validDocument(value: unknown): value is DocumentAttachment {
  if (value === null || typeof value !== "object") return false;
  const document = value as Partial<DocumentAttachment>;
  return typeof document.name === "string"
    && typeof document.path === "string"
    && typeof document.text === "string";
}

function validCitation(value: unknown): value is ChatCitation {
  if (value === null || typeof value !== "object") return false;
  const citation = value as Partial<ChatCitation>;
  return typeof citation.name === "string"
    && typeof citation.path === "string"
    && typeof citation.offset === "number"
    && Number.isInteger(citation.offset)
    && citation.offset >= 0
    && (citation.score === undefined || (typeof citation.score === "number" && Number.isFinite(citation.score)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const optionalString = (value: unknown) => value === undefined || typeof value === "string";

function validContentPart(value: unknown): value is ChatContentPart {
  if (!isRecord(value)) return false;
  switch (value.type) {
    case "text": return typeof value.text === "string";
    case "image_url": return isRecord(value.image_url) && typeof value.image_url.url === "string";
    case "video_url": return isRecord(value.video_url) && typeof value.video_url.url === "string";
    case "input_audio": return isRecord(value.input_audio) && typeof value.input_audio.data === "string" && typeof value.input_audio.format === "string";
    case "input_video": return isRecord(value.input_video) && optionalString(value.input_video.data) && optionalString(value.input_video.url);
    case "aiolm_media": return isRecord(value.media) && typeof value.media.ref === "string" && ["image", "audio", "video"].includes(value.media.kind as string);
    default: return false;
  }
}

function validRequestMessage(value: unknown): value is ChatRequestMessage {
  if (!isRecord(value) || !["system", "user", "assistant", "tool"].includes(value.role as string)) return false;
  return (typeof value.content === "string" || (Array.isArray(value.content) && value.content.every(validContentPart)))
    && optionalString(value.tool_call_id) && optionalString(value.name)
    && (value.tool_calls === undefined || (Array.isArray(value.tool_calls) && value.tool_calls.every((call) => isRecord(call)
      && typeof call.id === "string" && call.type === "function" && isRecord(call.function)
      && typeof call.function.name === "string" && typeof call.function.arguments === "string")));
}

function validRetryTool(value: unknown): value is ChatRetryTool {
  if (!isRecord(value) || !isRecord(value.definition)) return false;
  const definition = value.definition.function;
  return typeof value.serverId === "string" && typeof value.serverName === "string" && typeof value.toolName === "string"
    && value.definition.type === "function" && isRecord(definition) && typeof definition.name === "string"
    && optionalString(definition.description) && isRecord(definition.parameters);
}

export function validRetrySnapshot(value: unknown): value is ChatRetrySnapshot {
  if (!isRecord(value) || value.version !== 1) return false;
  if ("unavailable" in value) return value.unavailable === "local-instructions" || value.unavailable === "too-large";
  return typeof value.text === "string"
    && Array.isArray(value.images) && value.images.every(validImage)
    && Array.isArray(value.documents) && value.documents.every(validDocument)
    && Array.isArray(value.history) && value.history.length > 0 && value.history.every(validRequestMessage)
    && (value.tools === undefined || (Array.isArray(value.tools) && value.tools.every(validRetryTool)));
}

/** Undo records are native ids: short, plain characters only. */
export function sanitizeFileChanges(value: unknown): ChatFileChanges | undefined {
  if (!isRecord(value) || typeof value.turnId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(value.turnId)) return undefined;
  return { turnId: value.turnId, ...(value.undone === true ? { undone: true, ...(value.partial === true ? { partial: true } : {}) } : {}) };
}

export function validToolRound(value: unknown): value is "cancelled" | "failed" {
  return value === "cancelled" || value === "failed";
}

function validMessage(value: unknown): value is ChatHistoryMessage {
  if (value === null || typeof value !== "object") return false;
  const message = value as Partial<ChatHistoryMessage>;
  return (message.role === "user" || message.role === "assistant")
    && typeof message.content === "string"
    && (message.images === undefined || (Array.isArray(message.images) && message.images.every(validImage)))
    && (message.documents === undefined || (Array.isArray(message.documents) && message.documents.every(validDocument)))
    && (message.reasoning === undefined || typeof message.reasoning === "string")
    && (message.interrupted === undefined || typeof message.interrupted === "boolean")
    && (message.failed === undefined || typeof message.failed === "boolean")
    && (message.citations === undefined || (Array.isArray(message.citations) && message.citations.every(validCitation)));
}

const TITLE_SOURCES = new Set<string>(["default", "fallback", "auto", "user"]);

function validTitleSource(value: unknown): value is ChatThreadTitleSource {
  return typeof value === "string" && TITLE_SOURCES.has(value);
}

/** Project ids are native ids: short, plain characters only. */
function validProjectId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

export function normalizeThread(value: unknown): ChatThread | null {
  if (value === null || typeof value !== "object") return null;
  const thread = value as Partial<ChatThread>;
  if (typeof thread.id !== "string" || !thread.id || typeof thread.title !== "string") return null;
  if (!Array.isArray(thread.messages) || !thread.messages.every(validMessage)) return null;
  const sessionId = sanitizeSessionId(thread.sessionId);
  return {
    id: thread.id,
    title: thread.title.trim() || "New conversation",
    ...(validTitleSource(thread.titleSource) ? { titleSource: thread.titleSource } : {}),
    systemPrompt: typeof thread.systemPrompt === "string" ? thread.systemPrompt : "You are a helpful assistant.",
    ...(thread.useDefaultSystemPrompt === false ? { useDefaultSystemPrompt: false } : {}),
    ...(thread.mediaBeforeText === true ? { mediaBeforeText: true } : {}),
    ...(typeof thread.autoSkills === "boolean" ? { autoSkills: thread.autoSkills } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(validProjectId(thread.projectId) ? { projectId: thread.projectId } : {}),
    ...(typeof thread.branchOf === "string" && thread.branchOf.trim() ? { branchOf: thread.branchOf.trim().slice(0, 256) } : {}),
    ...(thread.pinned === true ? { pinned: true } : {}),
    ...(thread.archived === true ? { archived: true } : {}),
    ...(thread.unread === true ? { unread: true } : {}),
    createdAt: typeof thread.createdAt === "number" ? thread.createdAt : Date.now(),
    updatedAt: typeof thread.updatedAt === "number" ? thread.updatedAt : Date.now(),
    // Tool rows, undo records and summaries are extras: an unreadable one is
    // dropped, not the conversation.
    messages: thread.messages.map((message) => {
      if (message.tools === undefined && message.fileChanges === undefined && message.contextSummary === undefined) return message;
      const { tools: saved, fileChanges: savedChanges, contextSummary, ...rest } = message;
      const tools = saved === undefined ? undefined : sanitizeToolActivities(saved);
      // Only replies change files.
      const fileChanges = rest.role === "assistant" ? sanitizeFileChanges(savedChanges) : undefined;
      return {
        ...rest,
        ...(tools ? { tools } : {}),
        ...(fileChanges ? { fileChanges } : {}),
        ...(typeof contextSummary === "string" && contextSummary.trim() ? { contextSummary } : {}),
      };
    }),
  };
}

export function normalizeWorkspace(value: unknown): ChatWorkspace | null {
  if (value === null || typeof value !== "object") return null;
  const parsed = value as Partial<ChatWorkspace>;
  const threads = Array.isArray(parsed.threads)
    ? parsed.threads.map(normalizeThread).filter((thread): thread is ChatThread => thread !== null)
    : [];
  const first = threads[0];
  if (!first) return null;
  const activeThreadId = typeof parsed.activeThreadId === "string" && threads.some((thread) => thread.id === parsed.activeThreadId)
    ? parsed.activeThreadId
    : first.id;
  return { activeThreadId, threads };
}

export function parseWorkspace(raw: string | null): ChatWorkspace | null {
  if (!raw || raw.length > PERSISTED_RAW_LIMIT) return null;
  try {
    return normalizeWorkspace(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function safeThread(thread: ChatThread, nativeRuntime: boolean): ChatThread {
  const { sessionId: rawSessionId, autoSkills: rawAutoSkills, titleSource: rawTitleSource, ...rest } = thread;
  const sessionId = sanitizeSessionId(rawSessionId);
  const limits = persistLimits(nativeRuntime);
  return {
    ...rest,
    ...(validTitleSource(rawTitleSource) ? { titleSource: rawTitleSource } : {}),
    ...(typeof rawAutoSkills === "boolean" ? { autoSkills: rawAutoSkills } : {}),
    ...(sessionId ? { sessionId } : {}),
    systemPrompt: thread.systemPrompt.slice(0, limits.text),
    messages: thread.messages.slice(-limits.messages).map((message, index, kept) => {
      const safeMessage: ChatHistoryMessage = {
        role: message.role,
        content: message.content.slice(0, limits.text),
      };
      // An unreadable time is dropped rather than rejecting the conversation.
      if (validMessageTime(message.createdAt)) safeMessage.createdAt = message.createdAt;
      if (message.role === "assistant" && typeof message.model === "string" && message.model.trim()) {
        safeMessage.model = message.model.trim().slice(0, 4096);
      }
      if (message.reasoning !== undefined) safeMessage.reasoning = message.reasoning.slice(0, limits.reasoning);
      if (message.interrupted) safeMessage.interrupted = true;
      if (message.failed) safeMessage.failed = true;
      if (message.role === 'assistant' && typeof message.finishReason === 'string' && message.finishReason) {
        safeMessage.finishReason = message.finishReason.slice(0, 128);
      }
      if (message.role === 'assistant' && validToolRound(message.toolRound)) safeMessage.toolRound = message.toolRound;
      if (message.images !== undefined) {
        safeMessage.images = message.images.slice(0, limits.attachments).map((image) => ({
          name: image.name,
          ...(image.ref ? { ref: image.ref, kind: image.kind ?? 'image', mime: image.mime, sizeBytes: image.sizeBytes } : {}),
          ...(image.preparation && validMediaPreparation(image.preparation, image) ? { preparation: copyMediaPreparation(image.preparation) } : {}),
          dataUrl: image.ref ? '' : image.dataUrl.length <= (nativeRuntime ? 64 * 1024 * 1024 : LOCAL_IMAGE_LIMIT) ? image.dataUrl : "",
        }));
      }
      if (message.documents !== undefined) {
        safeMessage.documents = message.documents.slice(0, limits.attachments).map((document) => ({
          ...document,
          text: document.text.slice(0, limits.document),
        }));
      }
      if (message.citations !== undefined) safeMessage.citations = message.citations.slice(0, limits.citations);
      if (message.role === "assistant") {
        const tools = sanitizeToolActivities(message.tools, limits.reasoning);
        if (tools) safeMessage.tools = tools;
        const fileChanges = sanitizeFileChanges(message.fileChanges);
        if (fileChanges) safeMessage.fileChanges = fileChanges;
      }
      if (typeof message.contextSummary === "string" && message.contextSummary.trim()) {
        safeMessage.contextSummary = message.contextSummary.slice(0, limits.text);
      }
      const metrics = sanitizeResponseMetrics(message.metrics);
      if (metrics) safeMessage.metrics = metrics;
      // Only the last reply can be retried; an earlier snapshot is superseded.
      if (message.role === "assistant" && index === kept.length - 1 && validRetrySnapshot(message.retry)) safeMessage.retry = message.retry;
      return safeMessage;
    }),
  };
}

function localSafeWorkspace(workspace: ChatWorkspace, nativeRuntime: boolean): ChatWorkspace {
  const active = workspace.threads.find((thread) => thread.id === workspace.activeThreadId);
  const orderedThreads = active
    ? [active, ...workspace.threads.filter((thread) => thread.id !== active.id)]
    : workspace.threads;
  return {
    ...workspace,
    threads: (nativeRuntime ? orderedThreads : orderedThreads.slice(0, PERSISTED_THREADS_LIMIT)).map((thread) => safeThread(thread, nativeRuntime)),
  };
}

/** Only a draft with no conversation-specific choices can be reused or omitted. */
export function isPristineThread(thread: ChatThread): boolean {
  return thread.messages.length === 0
    && !thread.systemPrompt.trim()
    && thread.useDefaultSystemPrompt !== false
    && thread.mediaBeforeText !== true
    && thread.autoSkills === undefined
    && thread.pinned !== true
    && thread.archived !== true
    && thread.branchOf === undefined
    && thread.title === "New conversation";
}

export function persistedWorkspace(workspace: ChatWorkspace, nativeRuntime: boolean): ChatWorkspace {
  const safe = localSafeWorkspace(workspace, nativeRuntime);
  const threads = safe.threads.filter((thread) => !isPristineThread(thread) || thread.id === safe.activeThreadId);
  return {
    ...safe,
    threads: threads.length ? threads : safe.threads.slice(0, 1),
    activeThreadId: threads.some((thread) => thread.id === safe.activeThreadId)
      ? safe.activeThreadId
      : threads[0]?.id ?? safe.activeThreadId,
  };
}
