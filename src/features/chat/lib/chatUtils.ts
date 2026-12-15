import type { ChatContentPart, ChatMessage, ChatToolDefinition } from "@/shared/api/types";
import type { JsonObject } from "@/shared/config/tuning/tuningValidation";
import type { ChatCitation, DocumentAttachment, ImageAttachment } from "@/shared/api/types/media.ts";
import type { DocumentChunk, RankedDocumentChunk } from "./chatTypes.ts";
import { validMediaPreparation } from './composer/mediaPreparationHistory.ts';

export type { DocumentChunk, ImageAttachment, RankedDocumentChunk } from "./chatTypes.ts";

function queryTerms(query: string): string[] {
  return Array.from(new Set((query.toLocaleLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu) ?? []).slice(0, 32)));
}

const DOCUMENT_CHUNK_SIZE = 1800;

/** Query terms are literal text; count non-overlapping matches without match arrays. */
function countTerm(text: string, term: string): number {
  let count = 0;
  let offset = 0;
  while ((offset = text.indexOf(term, offset)) !== -1) {
    count += 1;
    offset += term.length;
  }
  return count;
}

export function rankDocumentChunks(documents: DocumentAttachment[], query = ""): DocumentChunk[] {
  const terms = queryTerms(query);
  return splitDocumentChunks(documents)
    .map((chunk) => {
      const lower = chunk.text.toLocaleLowerCase();
      const score = terms.reduce((total, term) => total + countTerm(lower, term), 0);
      return { ...chunk, score };
    })
    .sort((left, right) => right.score - left.score || left.document.name.localeCompare(right.document.name) || left.order - right.order);
}

export function splitDocumentChunks(documents: DocumentAttachment[], size = DOCUMENT_CHUNK_SIZE, limit = Infinity): DocumentChunk[] {
  const chunks: DocumentChunk[] = [];
  for (const document of documents) {
    if (chunks.length >= limit) break;
    const text = document.text;
    for (let offset = 0, order = 0; offset < text.length && chunks.length < limit; offset += size, order += 1) {
      chunks.push({ document, text: text.slice(offset, offset + size), score: 0, order, offset });
    }
  }
  return chunks;
}

export function buildVectorDocumentContext(
  chunks: DocumentChunk[],
  vectors: number[][],
  queryIndex: number,
  maxChars = 12_000,
): string | null {
  const ranked = rankVectorDocumentChunks(chunks, vectors, queryIndex);
  return rankedDocumentContext(ranked, maxChars);
}

function rankedDocumentContext(ranked: RankedDocumentChunk[], maxChars: number): string | null {
  if (ranked.length === 0) return null;
  const sections: string[] = [];
  let used = 0;
  for (const item of ranked) {
    const section = `\n[Attached document: ${item.chunk.document.name} @ ${item.chunk.offset}]\n${item.chunk.text}\n[/Attached document]`;
    if (used + section.length > maxChars && sections.length > 0) continue;
    sections.push(section);
    used += section.length;
    if (used >= maxChars) break;
  }
  return sections.length ? `\n\nRelevant vector-retrieved context:${sections.join("")}` : null;
}

export function rankVectorDocumentChunks(
  chunks: DocumentChunk[],
  vectors: number[][],
  queryIndex: number,
): RankedDocumentChunk[] {
  const query = vectors[queryIndex];
  if (!query || query.length === 0 || chunks.length === 0) return [];
  const queryNorms = new Map<number, number>();
  return chunks
    .map((chunk, index) => ({ chunk, score: cosineSimilarity(vectors[index] ?? [], query, queryNorms) }))
    .filter((item) => Number.isFinite(item.score))
    .sort((left, right) => right.score - left.score || left.chunk.order - right.chunk.order);
}

function rankedDocumentSources(ranked: RankedDocumentChunk[]): string[] {
  return ranked.map(({ chunk, score }) => `${chunk.document.name} @ ${chunk.offset} (${score.toFixed(2)})`);
}

function rankedDocumentCitations(ranked: RankedDocumentChunk[]): ChatCitation[] {
  return ranked.map(({ chunk, score }) => ({
    name: chunk.document.name,
    path: chunk.document.path,
    offset: chunk.offset,
    score: Number(score.toFixed(4)),
  }));
}

/** Reuse one ranking for the prompt context and its displayed source metadata. */
export function buildVectorDocumentRetrieval(
  chunks: DocumentChunk[],
  vectors: number[][],
  queryIndex: number,
  maxChars = 12_000,
  limit = 4,
) {
  const ranked = rankVectorDocumentChunks(chunks, vectors, queryIndex);
  const sources = ranked.slice(0, Math.max(1, limit));
  return {
    documentContext: rankedDocumentContext(ranked, maxChars),
    retrievalSources: rankedDocumentSources(sources),
    retrievalCitations: rankedDocumentCitations(sources),
  };
}

function cosineSimilarity(left: number[], right: number[], rightNorms: Map<number, number>): number {
  const length = Math.min(left.length, right.length);
  // Different vector lengths use different query prefixes within this ranking.
  let rightNorm = rightNorms.get(length);
  if (rightNorm === undefined) {
    rightNorm = 0;
    // The shared prefix length bounds both dense embedding arrays.
    for (let index = 0; index < length; index += 1) rightNorm += right[index]! ** 2;
    rightNorms.set(length, rightNorm);
  }
  let dot = 0;
  let leftNorm = 0;
  for (let index = 0; index < length; index += 1) {
    // The shared prefix length bounds both dense embedding arrays.
    const leftValue = left[index]!;
    const rightValue = right[index]!;
    dot += leftValue * rightValue;
    leftNorm += leftValue ** 2;
  }
  return leftNorm > 0 && rightNorm > 0 ? dot / Math.sqrt(leftNorm * rightNorm) : 0;
}

export function buildDocumentContext(documents: DocumentAttachment[], maxChars = 12_000, query = ""): string {
  const budget = Math.max(256, Math.floor(maxChars));
  let used = 0;
  let context = "";
  for (const document of documents) {
    const prefix = `\n\n[Attached document: ${document.name}]\n`;
    const suffix = "\n[/Attached document]";
    // Preserve attachment order, but do not rank later documents once no part
    // of them can enter the bounded request context.
    if (budget - used - prefix.length - suffix.length <= 0) return context;
    const chunks = document.text.length <= budget
      ? [{ document, text: document.text, score: 0, order: 0, offset: 0 }]
      : rankDocumentChunks([document], query);
    for (const chunk of chunks) {
      const remaining = budget - used - prefix.length - suffix.length;
      if (remaining <= 0) return context;
      const text = chunk.text.slice(0, remaining);
      const truncated = text.length < chunk.text.length || chunk.document.text.length > chunk.text.length ? "\n[document excerpt truncated]" : "";
      context += `${prefix}${text}${truncated}${suffix}`;
      used = context.length;
    }
  }
  return context;
}

export function buildMultimodalContent(text: string, images: ImageAttachment[], mediaBeforeText = false): ChatContentPart[] {
  const parts: ChatContentPart[] = [];
  if (!mediaBeforeText && text.trim()) parts.push({ type: "text", text: text.trim() });
  for (const image of images) {
    if (image.preparation) {
      if (!validMediaPreparation(image.preparation, image)) throw new Error(`Attachment preparation is unavailable: ${image.name}`);
      if (image.preparation.kind === 'transcription') {
        parts.push({ type: 'text', text: `[Audio transcript: ${image.name}]\n${image.preparation.text}\n[/Audio transcript]` });
      } else {
        parts.push({ type: 'text', text: `[Sampled video frames: ${image.name}. Audio track is not included.]` });
        for (const frame of image.preparation.frames) {
          parts.push({ type: 'text', text: `[Frame at ${frame.timestampSeconds.toFixed(2)} seconds]` });
          parts.push({ type: 'aiolm_media', media: { ref: frame.ref, kind: 'image' } });
        }
      }
    } else if (image.ref) parts.push({ type: 'aiolm_media', media: { ref: image.ref, kind: image.kind ?? 'image' } });
    else if ((image.kind ?? 'image') === 'image' && image.dataUrl) parts.push({ type: "image_url", image_url: { url: image.dataUrl } });
    else throw new Error(`Attachment is unavailable: ${image.name}`);
  }
  if (mediaBeforeText && text.trim()) parts.push({ type: "text", text: text.trim() });
  return parts;
}

export function contentText(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  return content
    .filter((part): part is Extract<ChatContentPart, { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join(" ");
}

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let nonAscii = 0;
  let cjk = 0;
  for (const character of text) {
    const code = character.codePointAt(0)!;
    if ((code >= 0x3400 && code <= 0x9fff) || (code >= 0x3040 && code <= 0x30ff)
      || (code >= 0xac00 && code <= 0xd7af)) cjk += 1;
    else if (code <= 0x7f) ascii += 1;
    else nonAscii += 1;
  }
  return Math.max(1, Math.ceil(ascii / 4 + nonAscii / 2.5 + cjk / 1.8));
}

export function estimateMessageTokens(message: ChatMessage): number {
  const content = message.content;
  const textTokens = typeof content === "string" ? estimateTextTokens(content) : estimateTextTokens(contentText(content));
  const imageTokens = typeof content === "string" ? 0 : content.filter((part) => part.type === "image_url" || (part.type === 'aiolm_media' && part.media.kind === 'image')).length * 256;
  return Math.max(4, textTokens + imageTokens + 4);
}

export function estimateChatTokens(messages: ChatMessage[]): number {
  return messages.reduce((total, message) => total + estimateMessageTokens(message), 0);
}

/** Estimates tokens contributed by function tool schemas sent alongside the messages. */
export function estimateToolDefinitionsTokens(tools: readonly ChatToolDefinition[] | undefined): number {
  if (!tools?.length) return 0;
  return estimateTextTokens(JSON.stringify(tools));
}

/** Estimates total tokens of a chat request including messages and tool definitions. */
export function estimateRequestTokens(messages: ChatMessage[], tools?: readonly ChatToolDefinition[]): number {
  return estimateChatTokens(messages) + estimateToolDefinitionsTokens(tools);
}

export function capMaxTokens(options: JsonObject, promptTokens: number, contextSize: number): JsonObject {
  const next = { ...options };
  const requested = next.max_tokens;
  if (typeof requested !== "number" || !Number.isFinite(requested) || requested < 0) return next;
  const available = Math.max(1, Math.floor(contextSize - promptTokens - 64));
  next.max_tokens = Math.min(Math.floor(requested), available);
  return next;
}

function truncateMessage(message: ChatMessage, tokenBudget: number): ChatMessage {
  const budget = Math.max(4, Math.floor(tokenBudget));
  if (estimateMessageTokens(message) <= budget) return message;
  const source = typeof message.content === "string" ? message.content : contentText(message.content);
  const marker = "\n[context excerpt truncated]";
  let low = 0;
  let high = source.length;
  let best = "";
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidateText = `${source.slice(0, middle)}${middle < source.length ? marker : ""}`;
    const candidate = { ...message, content: candidateText };
    if (estimateMessageTokens(candidate) <= budget) {
      best = candidateText;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return { ...message, content: best };
}

export function trimChatHistory(
  messages: ChatMessage[],
  maxTokens: number,
  policy: "rollingWindow" | "truncateMiddle" = "rollingWindow",
): { messages: ChatMessage[]; trimmed: boolean } {
  const budget = Math.max(256, Math.floor(maxTokens));
  if (estimateChatTokens(messages) <= budget) return { messages, trimmed: false };

  const system = messages[0]?.role === "system" ? messages[0] : null;
  const systemBudget = Math.max(32, budget - 32);
  const boundedSystem = system && estimateMessageTokens(system) > systemBudget ? truncateMessage(system, systemBudget) : system;
  const rest = system ? messages.slice(1) : messages.slice();
  const turns: ChatMessage[][] = [];
  for (const message of rest) {
    if (message.role === "user") turns.push([message]);
    else turns.at(-1)?.push(message);
  }
  const kept: ChatMessage[] = [];
  let used = boundedSystem ? estimateMessageTokens(boundedSystem) : 0;
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    const firstMessage = turn?.[0];
    if (!turn || !firstMessage) continue;
    const cost = estimateChatTokens(turn);
    if (kept.length > 0 && used + cost > budget) break;
    if (kept.length === 0 && used + cost > budget) {
      kept.unshift(truncateMessage(firstMessage, budget - used));
      break;
    }
    kept.unshift(...turn);
    used += cost;
  }
  const first = turns[0];
  const latest = turns[turns.length - 1];
  if (policy === "truncateMiddle" && turns.length > 1 && kept.length < rest.length && first && latest) {
    const candidate = [...first, ...latest];
    if (estimateChatTokens(candidate) + (boundedSystem ? estimateMessageTokens(boundedSystem) : 0) <= budget) {
      return { messages: boundedSystem ? [boundedSystem, ...candidate] : candidate, trimmed: true };
    }
  }
  return { messages: boundedSystem ? [boundedSystem, ...kept] : kept, trimmed: true };
}
