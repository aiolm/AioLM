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
  /**
   * AioLM's own estimate of the same prompt from its text. Beside
   * `contextTokens` it says how the engine counts this conversation, so an
   * estimate of a changed request can be scaled to the engine's count.
   */
  promptEstimate?: number;
  /**
   * Each model request behind one reply, in order, when tool calls made it
   * take more than one. The fields above then hold their combined values.
   */
  requests?: ResponseMetrics[];
}

/**
 * Bounds what a stored history may carry. A reply that pauses at the default
 * 100 tool rounds and is continued once makes 201 requests. Kept as a literal
 * so lowering the default never drops breakdowns already saved.
 */
const MAX_STORED_REQUESTS = 256;

interface ObservedMetrics {
  preparationMs?: number;
  firstTokenMs?: number;
  requestMs?: number;
  promptEstimate?: number;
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
  const nativeCacheTokens = tokenCount(timings?.cache_n);
  const cachedTokens = nativeCacheTokens ?? tokenCount(usage?.prompt_tokens_details?.cached_tokens);
  const promptTokens = tokenCount(usage?.prompt_tokens) ?? tokenCount(usage?.input_tokens);
  const nativePromptTokens = tokenCount(timings?.prompt_n);
  // llama.cpp splits the prompt into processed and cached parts; usage totals include both.
  const contextTokens = nativePromptTokens !== undefined && nativeCacheTokens !== undefined
    ? nativePromptTokens + nativeCacheTokens
    : promptTokens ?? (nativePromptTokens !== undefined ? nativePromptTokens + (cachedTokens ?? 0) : undefined);
  // A prompt total alone cannot distinguish newly processed tokens from cache reuse.
  const uncachedTokens = promptTokens !== undefined && cachedTokens !== undefined && cachedTokens <= promptTokens
    ? promptTokens - cachedTokens : undefined;
  const preparationMs = nonnegativeNumber(observed.preparationMs);
  const firstTokenMs = nonnegativeNumber(observed.firstTokenMs);
  const requestMs = nonnegativeNumber(observed.requestMs);
  const promptEstimate = tokenCount(observed.promptEstimate);
  const generationTokens = tokenCount(timings?.predicted_n) ?? tokenCount(usage?.completion_tokens) ?? tokenCount(usage?.output_tokens);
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
    ...(promptEstimate !== undefined ? { promptEstimate } : {}),
  };
}

function sum(values: (number | undefined)[]): number | undefined {
  let total = 0;
  for (const value of values) {
    if (value === undefined) return undefined;
    total += value;
  }
  return total;
}

function phaseRateMs(phase: PhaseMetrics): number | undefined {
  if (phase.tokens === 0) return 0;
  return phase.tokens !== undefined && phase.tokensPerSecond !== undefined && phase.tokensPerSecond > 0
    ? phase.tokens / phase.tokensPerSecond * 1000 : undefined;
}

function hasPhaseRate(phase: PhaseMetrics): boolean {
  return phaseRateMs(phase) !== undefined;
}

function combinePhase(completedPhases: PhaseMetrics[], currentPhase?: PhaseMetrics): PhaseMetrics {
  const tokens = sum([
    ...completedPhases.map(phase => phase.tokens),
    ...(currentPhase && currentPhase.tokens !== undefined ? [currentPhase.tokens] : []),
  ]);
  const durationMs = sum([
    ...completedPhases.map(phase => phase.durationMs),
    ...(currentPhase && currentPhase.durationMs !== undefined ? [currentPhase.durationMs] : []),
  ]);
  // Each request's own rate defines its time, so a runtime that times N-1
  // decode intervals is weighed the way it reported itself. An in-progress
  // request without a rate yet is left out so earlier rounds keep theirs.
  const ratePhases = [
    ...completedPhases,
    ...(currentPhase && hasPhaseRate(currentPhase) ? [currentPhase] : []),
  ];
  const rateMs = sum(ratePhases.map(phaseRateMs));
  const rateTokens = sum(ratePhases.map(phase => phase.tokens));
  const tokensPerSecond = rateTokens !== undefined && rateMs !== undefined && rateMs > 0
    ? nonnegativeNumber(rateTokens / rateMs * 1000) : undefined;
  return {
    ...(tokens !== undefined ? { tokens } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(tokensPerSecond !== undefined ? { tokensPerSecond } : {}),
  };
}

/**
 * Combines the model requests behind one reply. `completed` requests count
 * as they are, so a value a runtime never reported stays unknown in the
 * total. The `current` request may still be running or have been stopped:
 * a field or rate it has not reported yet is left out so earlier requests
 * keep showing their totals.
 */
export function combineResponseMetrics(completed: ResponseMetrics[], current?: ResponseMetrics): ResponseMetrics | undefined {
  const requests = (current ? [...completed, current] : completed).map(({ requests: _nested, ...request }) => request);
  if (requests.length <= 1) return requests[0];
  const phase = (stage: "pp" | "tg") => combinePhase(completed.map(request => request[stage]), current?.[stage]);
  const first = requests[0]!;
  const last = requests[requests.length - 1]!;
  const latestCompleted = completed[completed.length - 1];
  const sumWithCurrent = (pick: (request: ResponseMetrics) => number | undefined) => sum([
    ...completed.map(pick),
    ...(current && pick(current) !== undefined ? [pick(current)] : []),
  ]);
  const preparationMs = sumWithCurrent(request => request.preparationMs);
  const requestMs = sumWithCurrent(request => request.requestMs);
  const cachedTokens = sumWithCurrent(request => request.cachedTokens);
  const contextTokens = current ? (current.contextTokens ?? latestCompleted?.contextTokens) : last.contextTokens;
  const promptEstimate = current ? (current.promptEstimate ?? latestCompleted?.promptEstimate) : last.promptEstimate;
  return {
    pp: phase("pp"),
    tg: phase("tg"),
    ...(preparationMs !== undefined ? { preparationMs } : {}),
    // The reply first showed output during its first request.
    ...(first.firstTokenMs !== undefined ? { firstTokenMs: first.firstTokenMs } : {}),
    ...(requestMs !== undefined ? { requestMs } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    // The context is what the latest request held, not a sum.
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(promptEstimate !== undefined ? { promptEstimate } : {}),
    requests,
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

function sanitizeRequest(record: Record<string, unknown>): ResponseMetrics | undefined {
  const result: ResponseMetrics = { pp: sanitizePhase(record.pp), tg: sanitizePhase(record.tg) };
  for (const key of ["preparationMs", "firstTokenMs", "requestMs"] as const) {
    const duration = nonnegativeNumber(record[key]);
    if (duration !== undefined) result[key] = duration;
  }
  for (const key of ["cachedTokens", "contextTokens", "promptEstimate"] as const) {
    const tokens = tokenCount(record[key]);
    if (tokens !== undefined) result[key] = tokens;
  }
  return Object.keys(result.pp).length || Object.keys(result.tg).length || Object.keys(result).length > 2
    ? result : undefined;
}

export function sanitizeResponseMetrics(value: unknown): ResponseMetrics | undefined {
  const record = asRecord(value);
  const result = sanitizeRequest(record);
  if (!result || !Array.isArray(record.requests)) return result;
  // A breakdown is kept only whole: a dropped request would leave the totals
  // above describing requests the list no longer shows.
  const requests = record.requests.slice(0, MAX_STORED_REQUESTS + 1).map(request => sanitizeRequest(asRecord(request)));
  if (requests.length > 1 && requests.length <= MAX_STORED_REQUESTS && requests.every(request => request !== undefined)) {
    result.requests = requests;
  }
  return result;
}
