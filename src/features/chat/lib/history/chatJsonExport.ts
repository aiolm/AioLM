import type { ChatHistoryMessage, ChatThread } from "@/shared/api/types/conversations";
import { formatModelLabel, normalizeDisplayPath, normalizeDisplayText } from "@/shared/lib/displayPaths";
import { sanitizeResponseMetrics } from "@/shared/lib/metrics";

export const CONVERSATION_JSON_EXPORT_SCHEMA = "aiolm.conversation.v1" as const;

function exportModel(model: string | undefined): string | undefined {
  if (!model?.trim()) return undefined;
  return formatModelLabel(model.trim());
}

function codePointLength(text: string): number {
  let count = 0;
  for (const _char of text) count += 1;
  return count;
}

function exportAttachments(message: ChatHistoryMessage): Record<string, unknown> | undefined {
  const documents = message.documents?.map((document) => ({
    name: normalizeDisplayPath(document.name),
    charCount: codePointLength(document.text),
  }));
  const media = message.images?.map((image) => ({
    name: normalizeDisplayPath(image.name),
    ...(image.kind !== undefined ? { kind: image.kind } : {}),
    ...(image.mime !== undefined ? { mime: image.mime } : {}),
    ...(image.sizeBytes !== undefined ? { sizeBytes: image.sizeBytes } : {}),
  }));
  if (!documents?.length && !media?.length) return undefined;
  return {
    ...(documents?.length ? { documents } : {}),
    ...(media?.length ? { media } : {}),
  };
}

function exportCitations(message: ChatHistoryMessage): Record<string, unknown>[] | undefined {
  const citations = message.citations?.map((citation) => ({
    name: normalizeDisplayPath(citation.name),
    offset: citation.offset,
    ...(citation.score !== undefined ? { score: citation.score } : {}),
  }));
  return citations?.length ? citations : undefined;
}

function exportTools(message: ChatHistoryMessage): Record<string, unknown>[] | undefined {
  const tools = message.tools?.map((tool) => ({
    id: tool.id,
    name: tool.name,
    source: tool.source,
    summary: normalizeDisplayText(tool.summary),
    status: tool.status,
    ...(tool.startedAt !== undefined ? { startedAt: tool.startedAt } : {}),
    ...(tool.durationMs !== undefined ? { durationMs: tool.durationMs } : {}),
    ...(tool.exitCode !== undefined ? { exitCode: tool.exitCode } : {}),
    ...(tool.output !== undefined ? { output: normalizeDisplayText(tool.output) } : {}),
    ...(tool.error !== undefined ? { error: normalizeDisplayText(tool.error) } : {}),
    ...(tool.note !== undefined ? { note: tool.note } : {}),
    ...(tool.reasoning !== undefined ? { reasoning: tool.reasoning } : {}),
    ...(tool.links?.length ? {
      links: tool.links.map((link) => ({ title: normalizeDisplayText(link.title), url: link.url })),
    } : {}),
  }));
  return tools?.length ? tools : undefined;
}

function exportMessage(message: ChatHistoryMessage): Record<string, unknown> {
  const model = exportModel(message.model);
  const attachments = exportAttachments(message);
  const citations = exportCitations(message);
  const tools = exportTools(message);
  const metrics = sanitizeResponseMetrics(message.metrics);
  return {
    role: message.role,
    content: message.content,
    ...(message.createdAt !== undefined ? { createdAt: message.createdAt } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(message.reasoning !== undefined ? { reasoning: message.reasoning } : {}),
    ...(message.finishReason !== undefined ? { finishReason: message.finishReason } : {}),
    ...(message.interrupted !== undefined ? { interrupted: message.interrupted } : {}),
    ...(message.failed !== undefined ? { failed: message.failed } : {}),
    ...(message.toolRound !== undefined ? { toolRound: message.toolRound } : {}),
    ...(message.contextSummary !== undefined ? { contextSummary: message.contextSummary } : {}),
    ...(attachments !== undefined ? { attachments } : {}),
    ...(citations !== undefined ? { citations } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(metrics !== undefined ? { metrics } : {}),
  };
}

/** Builds a portable export without local paths, inline media or retry internals. */
export function buildConversationExportObject(
  thread: ChatThread,
  messages: readonly ChatHistoryMessage[] = thread.messages,
  exportedAt = new Date().toISOString(),
): Record<string, unknown> {
  return {
    schema: CONVERSATION_JSON_EXPORT_SCHEMA,
    exportedAt,
    conversation: {
      id: thread.id,
      title: normalizeDisplayText(thread.title).trim() || "Conversation",
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      systemPrompt: thread.systemPrompt,
      ...(thread.useDefaultSystemPrompt !== undefined ? { useDefaultSystemPrompt: thread.useDefaultSystemPrompt } : {}),
      ...(thread.mediaBeforeText !== undefined ? { mediaBeforeText: thread.mediaBeforeText } : {}),
      ...(thread.branchOf !== undefined ? { branchOf: thread.branchOf } : {}),
      ...(thread.pinned !== undefined ? { pinned: thread.pinned } : {}),
      ...(thread.archived !== undefined ? { archived: thread.archived } : {}),
      messages: messages.map(exportMessage),
    },
  };
}

/** Serializes a conversation as UTF-8 JSON with a trailing newline. */
export function formatConversationJson(
  thread: ChatThread,
  messages: readonly ChatHistoryMessage[] = thread.messages,
  exportedAt = new Date().toISOString(),
): string {
  return `${JSON.stringify(buildConversationExportObject(thread, messages, exportedAt), null, 2)}\n`;
}
