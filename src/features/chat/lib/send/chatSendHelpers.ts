import * as api from "@/shared/api/index";
import {
  buildDocumentContext, buildMultimodalContent, buildVectorDocumentRetrieval,
  splitDocumentChunks,
} from "../chatUtils";
import type { ChatHistoryMessage, ChatToolActivity } from "@/shared/api/types/conversations";
import type { ChatCitation, DocumentAttachment, ImageAttachment } from "@/shared/api/types/media";
import { loadDocumentVectors, saveDocumentVectors } from "../context/documentIndex";
import type { ChatMcpTool } from "../../hooks/conversation/useChatMcpTools";
import type { ChatPhase, PendingToolCall, RequestMetricsAccumulator } from "./chatSendTypes";

type Msg = ChatHistoryMessage;

export function sameImages(left: ImageAttachment[] | undefined, right: ImageAttachment[]) {
  return (left ?? []).length === right.length && (left ?? []).every((image, index) => (image.ref ?? image.dataUrl) === (right[index]?.ref ?? right[index]?.dataUrl)
    && JSON.stringify(image.preparation) === JSON.stringify(right[index]?.preparation));
}

/** Told to the model with a reply whose file changes the user undid, so it does not assume they remain. */
export const UNDONE_FILE_CHANGES_NOTE = "\n\n[The user later undid the file changes made in this reply. Read the files again before relying on their contents.]";
export const PARTLY_UNDONE_FILE_CHANGES_NOTE = "\n\n[The user later undid some of the file changes made in this reply or later ones and kept the others. Read the files again before relying on their contents.]";

/** What the model is told about a reply whose file changes were undone; empty for any other message. */
export function undoneFileChangesNote(message: ChatHistoryMessage): string {
  if (message.role !== "assistant" || !message.fileChanges?.undone) return "";
  return message.fileChanges.partial ? PARTLY_UNDONE_FILE_CHANGES_NOTE : UNDONE_FILE_CHANGES_NOTE;
}

const DIGEST_STATUSES = new Set<ChatToolActivity["status"]>(["done", "failed", "cancelled", "rejected"]);
const MAX_DIGEST_ROWS = 20;
const MAX_DIGEST_BODY_CHARS = 2_000;

/** Concise digest of tool steps for unfinished replies and declined calls. */
export function formatToolWorkDigest(tools: readonly ChatToolActivity[]): string {
  const relevant = tools.filter((row) => DIGEST_STATUSES.has(row.status));
  if (relevant.length === 0) return "";
  const rejected = relevant.filter((row) => row.status === "rejected");
  const others = relevant.filter((row) => row.status !== "rejected");
  const rejectedShown = rejected.slice(Math.max(0, rejected.length - MAX_DIGEST_ROWS));
  const otherCount = Math.max(0, MAX_DIGEST_ROWS - rejectedShown.length);
  const otherShown = others.slice(Math.max(0, others.length - otherCount));
  const shown = [...otherShown, ...rejectedShown];
  const skipped = relevant.length - shown.length;
  const includeNotes = rejected.length > 0;
  const rows = shown.map((row) => {
    // Only the user declines a call: on the approval card or at the system's own prompt.
    const meta: string[] = [row.status === "rejected" ? "declined by the user" : row.status];
    if (typeof row.exitCode === "number") meta.push(`exit ${row.exitCode}`);
    if (row.files?.length) meta.push(`files: ${row.files.join(", ")}`);
    if (row.error) meta.push(`error: ${row.error.slice(0, 160)}`);
    const note = includeNotes ? row.note?.trim() : undefined;
    return {
      head: `- ${row.name}${row.summary ? ` ${row.summary}` : ""}`,
      suffix: ` [${meta.join("; ")}]`,
      statusSuffix: ` [${row.status === "rejected" ? "declined by the user" : row.status}]`,
      note: note && note !== row.summary ? ` ${note}` : "",
    };
  });
  const header = "[Tool activity from this unfinished reply:\n";
  const lineCount = rows.length + (skipped > 0 ? 1 : 0);
  // Reserve space for the header, newlines between lines, and the closing "]".
  const totalBudget = Math.max(lineCount, MAX_DIGEST_BODY_CHARS - header.length - Math.max(0, lineCount - 1) - 1);
  const clip = (value: string, maxLength: number) => {
    if (maxLength <= 0) return "";
    if (value.length <= maxLength) return value;
    return `${value.slice(0, Math.max(0, maxLength - 1))}…`;
  };
  const desired = rows.map((row) => row.head.length + row.suffix.length + row.note.length);
  const budgets = new Array<number>(rows.length).fill(0);
  const skippedText = skipped > 0 ? `(${skipped} earlier tool steps omitted)` : "";
  const skippedBudget = skipped > 0 ? Math.min(skippedText.length, Math.max(1, Math.floor(totalBudget / lineCount))) : 0;
  let remaining = totalBudget - skippedBudget;
  // Allocate short rows only what they need first so longer (especially rejected) rows can use the leftover budget.
  const order = rows.map((_row, index) => index).sort((a, b) => {
    const aRejected = shown[a]?.status === "rejected" ? 0 : 1;
    const bRejected = shown[b]?.status === "rejected" ? 0 : 1;
    return aRejected - bRejected || desired[a]! - desired[b]!;
  });
  for (let pos = 0; pos < order.length; pos += 1) {
    const index = order[pos]!;
    const leftCount = order.length - pos;
    const fairShare = Math.max(1, Math.floor(remaining / leftCount));
    const take = Math.min(desired[index]!, fairShare);
    budgets[index] = take;
    remaining -= take;
  }
  for (const index of order) {
    if (remaining <= 0) break;
    const extra = Math.min(remaining, Math.max(0, desired[index]! - budgets[index]!));
    budgets[index]! += extra;
    remaining -= extra;
  }
  const lines: string[] = [];
  if (skipped > 0) lines.push(clip(skippedText, skippedBudget));
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    const lineBudget = Math.max(1, budgets[index]!);
    const main = `${row.head}${row.suffix}`;
    let fitted = main;
    if (main.length > lineBudget) {
      // Only keep the full metadata suffix if it still leaves meaningful room for the tool name/command.
      const minHeadRoom = Math.min(row.head.length, 24);
      const suffix = row.suffix.length + minHeadRoom + 1 <= lineBudget ? row.suffix : row.statusSuffix;
      if (suffix.length >= lineBudget) {
        fitted = clip(suffix, lineBudget);
      } else {
        const headLength = Math.max(0, lineBudget - suffix.length - 1);
        fitted = `${row.head.slice(0, headLength)}…${suffix}`;
      }
    }
    // The note is optional detail; never let it displace the command or status.
    lines.push(`${fitted}${clip(row.note, lineBudget - fitted.length)}`);
  }
  return `${header}${lines.join("\n")}]`;
}

export function toChatMessage(message: Msg, mediaBeforeText = false): api.ChatMessage {
  const undone = undoneFileChangesNote(message);
  const hasRejectedTool = message.role === "assistant"
    && message.tools?.some((row) => row.status === "rejected") === true;
  const toolDigest = message.role === "assistant" && message.tools?.length
    && (!message.content.trim() || hasRejectedTool)
    ? formatToolWorkDigest(message.tools)
    : "";
  let baseContent = message.content;
  if (toolDigest) {
    baseContent = baseContent.trim()
      ? `${baseContent}\n${toolDigest}`
      : toolDigest;
  }
  const content = `${baseContent}${undone}${buildDocumentContext(message.documents ?? [], 12_000, baseContent)}`;
  return {
    role: message.role,
    content: message.images?.length ? buildMultimodalContent(content, message.images, mediaBeforeText) : content,
  };
}

export function sameDocuments(left: DocumentAttachment[] | undefined, right: DocumentAttachment[]) {
  return (left ?? []).length === right.length && (left ?? []).every((document, index) => document.path === right[index]?.path);
}

export function validateToolArguments(schema: unknown, value: Record<string, unknown>): string | null {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return null;
  const objectSchema = schema as { required?: unknown; properties?: unknown };
  if (Array.isArray(objectSchema.required)) {
    for (const key of objectSchema.required) {
      if (typeof key === "string" && !Object.prototype.hasOwnProperty.call(value, key)) return `missing required field: ${key}`;
    }
  }
  if (objectSchema.properties && typeof objectSchema.properties === "object" && !Array.isArray(objectSchema.properties)) {
    for (const [key, rule] of Object.entries(objectSchema.properties as Record<string, unknown>)) {
      if (!Object.prototype.hasOwnProperty.call(value, key) || !rule || typeof rule !== "object") continue;
      const type = (rule as { type?: unknown }).type;
      const actual = value[key];
      if (type === "string" && typeof actual !== "string") return `${key} must be a string`;
      if (type === "number" && (typeof actual !== "number" || !Number.isFinite(actual))) return `${key} must be a number`;
      if (type === "integer" && (!Number.isInteger(actual))) return `${key} must be an integer`;
      if (type === "boolean" && typeof actual !== "boolean") return `${key} must be a boolean`;
      if (type === "array" && !Array.isArray(actual)) return `${key} must be an array`;
      if (type === "object" && (!actual || typeof actual !== "object" || Array.isArray(actual))) return `${key} must be an object`;
    }
  }
  return null;
}

export interface RetrievalResult {
  documentContext: string | null;
  retrievalSources: string[];
  retrievalCitations: ChatCitation[];
}

/** Vector-ranks attached documents against `text`, falling back to lexical order when embeddings are unavailable. */
export async function retrieveDocumentContext(pendingDocuments: DocumentAttachment[], text: string, model: string, apiKey: string, baseUrl: string, namespace = baseUrl, signal?: AbortSignal): Promise<RetrievalResult> {
  signal?.throwIfAborted();
  let documentContext: string | null = null;
  let retrievalSources = pendingDocuments.map((document) => `${document.name} (lexical fallback)`);
  let retrievalCitations: ChatCitation[] = pendingDocuments.map((document) => ({ name: document.name, path: document.path, offset: 0 }));
  if (pendingDocuments.length > 0 && text && model) {
    try {
      const chunks = splitDocumentChunks(pendingDocuments);
      const cachedVectors = await loadDocumentVectors(model, chunks, namespace);
      signal?.throwIfAborted();
      let chunkVectors: number[][];
      let queryVector: number[] | undefined;
      if (cachedVectors) {
        chunkVectors = cachedVectors;
        [queryVector] = await api.embedText(baseUrl, apiKey, model, [text], signal);
      } else {
        const vectors = await api.embedText(baseUrl, apiKey, model, [...chunks.map((chunk) => chunk.text), text], signal);
        signal?.throwIfAborted();
        chunkVectors = vectors.slice(0, chunks.length);
        queryVector = vectors[chunks.length];
        void saveDocumentVectors(model, chunks, chunkVectors, namespace).catch(() => undefined);
      }
      if (queryVector) {
        const rankedVectors = [...chunkVectors, queryVector];
        const retrieval = buildVectorDocumentRetrieval(chunks, rankedVectors, rankedVectors.length - 1, 12_000);
        documentContext = retrieval.documentContext;
        retrievalSources = retrieval.retrievalSources;
        retrievalCitations = retrieval.retrievalCitations;
      }
    } catch (cause) {
      signal?.throwIfAborted();
      if (cause instanceof DOMException && cause.name === 'AbortError') throw cause;
      // Older llama.cpp builds may not expose embeddings; lexical retrieval remains the safe fallback.
    }
  }
  // Lexical ranking scans the complete attachments, so only pay for it when
  // vector retrieval cannot provide context.
  signal?.throwIfAborted();
  documentContext ??= buildDocumentContext(pendingDocuments, 12_000, text);
  return { documentContext, retrievalSources, retrievalCitations };
}

export interface StreamAccumulator {
  assistant: string;
  reasoning: string;
  toolCalls: api.ChatToolCall[];
  finishReason?: string;
}

/** Builds the `chatStream` delta callback: accumulates content/reasoning/tool-call deltas into `streamRef` and throttles bubble repaint via `scheduleAssistantRender`. */
export function createStreamDeltaHandler(options: {
  streamRef: { current: StreamAccumulator };
  metricsRef: { current: RequestMetricsAccumulator };
  setPhase: (phase: ChatPhase) => void;
  scheduleAssistantRender: () => void;
}) {
  const { streamRef, metricsRef, setPhase, scheduleAssistantRender } = options;
  return (delta: api.ChatDelta) => {
    const generated = delta.content || delta.reasoning || delta.tool_calls?.some((tool) => tool.name || tool.arguments);
    if (generated) {
      const now = performance.now();
      if (metricsRef.current.firstTokenAt === undefined) {
        metricsRef.current.firstTokenAt = now;
        setPhase("decoding");
      }
      metricsRef.current.lastTokenAt = now;
    }
    if (delta.usage) metricsRef.current.usage = { ...metricsRef.current.usage, ...delta.usage };
    if (delta.timings) metricsRef.current.timings = { ...metricsRef.current.timings, ...delta.timings };
    if (delta.metrics) metricsRef.current.serverMetrics = { ...metricsRef.current.serverMetrics, ...delta.metrics };
    if (typeof delta.finish_reason === 'string' && delta.finish_reason) streamRef.current.finishReason = delta.finish_reason;
    if (delta.reasoning) streamRef.current.reasoning += delta.reasoning;
    if (delta.content) {
      streamRef.current.assistant += delta.content;
    }
    for (const toolDelta of delta.tool_calls ?? []) {
      const current = streamRef.current.toolCalls[toolDelta.index] ?? {
        id: toolDelta.id ?? `call-${toolDelta.index}`,
        type: "function" as const,
        function: { name: "", arguments: "" },
      };
      if (toolDelta.id) current.id = toolDelta.id;
      if (toolDelta.name) current.function.name += toolDelta.name;
      if (toolDelta.arguments) current.function.arguments += toolDelta.arguments;
      streamRef.current.toolCalls[toolDelta.index] = current;
    }
    scheduleAssistantRender();
  };
}

/** Validates an MCP call the model requested against the approved catalog; throws a user-facing message on any mismatch. */
export function resolveDetectedToolCall(toolCall: api.ChatToolCall, mcpEntryByFunctionName: Map<string, ChatMcpTool>): PendingToolCall {
  const entry = mcpEntryByFunctionName.get(toolCall.function.name);
  if (!entry) throw new Error(`The model requested an unapproved MCP tool: ${toolCall.function.name}`);
  let argumentsValue: unknown = {};
  try {
    argumentsValue = toolCall.function.arguments.trim() ? JSON.parse(toolCall.function.arguments) : {};
  } catch {
    throw new Error(`MCP tool ${entry.tool.name} returned invalid JSON arguments.`);
  }
  if (!argumentsValue || typeof argumentsValue !== "object" || Array.isArray(argumentsValue)) {
    throw new Error(`MCP tool ${entry.tool.name} arguments must be a JSON object.`);
  }
  const argumentError = validateToolArguments(entry.tool.input_schema, argumentsValue as Record<string, unknown>);
  if (argumentError) throw new Error(`MCP tool ${entry.tool.name} arguments invalid: ${argumentError}`);
  return {
    serverId: entry.serverId,
    serverName: entry.serverName,
    toolName: entry.tool.name,
    call: toolCall,
    argumentsValue: argumentsValue as Record<string, unknown>,
  };
}
