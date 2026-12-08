import type { StreamMetrics, StreamTimings, StreamUsage } from "../api/sse.ts";

export interface PhaseMetrics {
  tokens?: number;
  durationMs?: number;
  tokensPerSecond?: number;
}

export interface ResponseMetrics {
  pp: PhaseMetrics;
  tg: PhaseMetrics;
  preparationMs?: number;
  firstTokenMs?: number;
  requestMs?: number;
  cachedTokens?: number;
  /** The whole prompt in context, cached tokens included. */
  contextTokens?: number;
}

interface ObservedMetrics {
  preparationMs?: number;
  firstTokenMs?: number;
  requestMs?: number;
}

function nonnegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function tokenCount(value: unknown): number | undefined {
  const count = nonnegativeNumber(value);
  return count !== undefined && Number.isSafeInteger(count) ? count : undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function phaseMetrics(tokens: number | undefined, duration: unknown, rate: unknown, intervalTokens = tokens): PhaseMetrics {
  const durationMs = nonnegativeNumber(duration);
  const calculatedRate = intervalTokens !== undefined && durationMs !== undefined && durationMs > 0
    ? nonnegativeNumber(intervalTokens / durationMs * 1000) : undefined;
  const tokensPerSecond = nonnegativeNumber(rate) ?? calculatedRate;
  return {
    ...(tokens !== undefined ? { tokens } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(tokensPerSecond !== undefined ? { tokensPerSecond } : {}),
  };
}

export function buildResponseMetrics(
  usage: StreamUsage | undefined,
  timings: StreamTimings | undefined,
  observed: ObservedMetrics = {},
  serverMetrics?: StreamMetrics,
): ResponseMetrics {
  const cachedTokens = tokenCount(timings?.cache_n) ?? tokenCount(usage?.prompt_tokens_details?.cached_tokens);
  const promptTokens = tokenCount(usage?.prompt_tokens);
  const nativePromptTokens = tokenCount(timings?.prompt_n);
  // llama.cpp splits the prompt into processed and cached parts; usage totals include both.
  const contextTokens = nativePromptTokens !== undefined
    ? nativePromptTokens + (tokenCount(timings?.cache_n) ?? 0) : promptTokens;
  // A prompt total alone cannot distinguish newly processed tokens from cache reuse.
  const uncachedTokens = promptTokens !== undefined && cachedTokens !== undefined && cachedTokens <= promptTokens
    ? promptTokens - cachedTokens : undefined;
  const preparationMs = nonnegativeNumber(observed.preparationMs);
  const firstTokenMs = nonnegativeNumber(observed.firstTokenMs);
  const requestMs = nonnegativeNumber(observed.requestMs);
  const generationTokens = tokenCount(timings?.predicted_n) ?? tokenCount(usage?.completion_tokens);
  const nativeGenerationMs = nonnegativeNumber(timings?.predicted_ms);
  const serverGenerationMs = nonnegativeNumber(serverMetrics?.generation_time_ms);
  // vLLM measures first-to-last output, which contains N-1 decode intervals.
  // Its tokens_per_second also includes prefill and cannot serve as the TG rate.
  const generationIntervals = nativeGenerationMs === undefined && serverGenerationMs !== undefined && generationTokens !== undefined
    ? Math.max(0, generationTokens - 1) : generationTokens;
  return {
    pp: phaseMetrics(nativePromptTokens ?? uncachedTokens, timings?.prompt_ms, timings?.prompt_per_second),
    tg: phaseMetrics(generationTokens, nativeGenerationMs ?? serverGenerationMs, timings?.predicted_per_second, generationIntervals),
    ...(preparationMs !== undefined ? { preparationMs } : {}),
    ...(firstTokenMs !== undefined ? { firstTokenMs } : {}),
    ...(requestMs !== undefined ? { requestMs } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
  };
}

function sanitizePhase(value: unknown): PhaseMetrics {
  const record = asRecord(value);
  const tokens = tokenCount(record.tokens);
  const durationMs = nonnegativeNumber(record.durationMs);
  const tokensPerSecond = nonnegativeNumber(record.tokensPerSecond);
  return {
    ...(tokens !== undefined ? { tokens } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(tokensPerSecond !== undefined ? { tokensPerSecond } : {}),
  };
}

export function sanitizeResponseMetrics(value: unknown): ResponseMetrics | undefined {
  const record = asRecord(value);
  const result: ResponseMetrics = { pp: sanitizePhase(record.pp), tg: sanitizePhase(record.tg) };
  for (const key of ["preparationMs", "firstTokenMs", "requestMs"] as const) {
    const duration = nonnegativeNumber(record[key]);
    if (duration !== undefined) result[key] = duration;
  }
  for (const key of ["cachedTokens", "contextTokens"] as const) {
    const tokens = tokenCount(record[key]);
    if (tokens !== undefined) result[key] = tokens;
  }
  return Object.keys(result.pp).length || Object.keys(result.tg).length || Object.keys(result).length > 2
    ? result : undefined;
}
