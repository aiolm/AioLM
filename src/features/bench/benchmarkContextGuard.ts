import { providerOf } from '../../shared/api/providers';
import type { AppConfig } from '../../shared/api/types';
import { usesRuntimeDefault } from '../../shared/config/tuningDefaults';
import { tuningResetValues } from '../../shared/config/tuningResetValues';
import { OUTPUT_TOKENS, formatInputSize } from './performanceBenchConfig';

/** llama.cpp automatic `--parallel` defaults to a 4-slot unified KV pool unless capped explicitly. */
const LLAMA_AUTO_PARALLEL_SLOTS = 4;
const BYTES_PER_TOKEN_CONSERVATIVE = 4;
const CONTEXT_EXCEEDED_PATTERN =
  /context size has been exceeded|exceeds the available context size|exceed_context_size_error|maximum context length/i;

export interface BenchmarkContextAdvisory {
  effectiveCtxSize: number;
  isAppDefaultCtx: boolean;
  explicitParallel: number | null;
  activeSlots: number;
  maxPromptBytes: number;
  maxConcurrency: number;
  estimatedTotalTokens: number;
  perSlotTokens: number | null;
  estimatedPerRequestTokens: number;
}

export function benchmarkContextAdvisory(
  config: AppConfig | null | undefined,
  promptBytes: readonly number[],
  concurrencies: readonly number[],
): BenchmarkContextAdvisory | null {
  if (!config || providerOf(config) !== 'llama.cpp') return null;
  if (!promptBytes.length || !concurrencies.length) return null;

  const isAppDefaultCtx = usesRuntimeDefault(config, 'ctx_size');
  const rawDefaultCtx = tuningResetValues().ctx_size;
  const appDefaultCtx = typeof rawDefaultCtx === 'number' && rawDefaultCtx > 0 ? rawDefaultCtx : 4096;
  const effectiveCtxSize = isAppDefaultCtx ? appDefaultCtx : config.ctx_size;
  if (typeof effectiveCtxSize !== 'number' || !Number.isFinite(effectiveCtxSize) || effectiveCtxSize <= 0) {
    return null;
  }

  const explicitParallel =
    !usesRuntimeDefault(config, 'parallel') && typeof config.parallel === 'number' && config.parallel > 0
      ? config.parallel
      : null;

  const maxPromptBytes = Math.max(...promptBytes);
  const maxConcurrency = Math.max(...concurrencies);
  if (!Number.isFinite(maxPromptBytes) || !Number.isFinite(maxConcurrency) || maxConcurrency <= 0) {
    return null;
  }

  const activeSlots = explicitParallel ?? Math.min(maxConcurrency, LLAMA_AUTO_PARALLEL_SLOTS);
  const estimatedPerRequestTokens = Math.ceil(maxPromptBytes / BYTES_PER_TOKEN_CONSERVATIVE) + OUTPUT_TOKENS;
  const estimatedTotalTokens = estimatedPerRequestTokens * activeSlots;

  if (effectiveCtxSize >= estimatedTotalTokens) return null;

  return {
    effectiveCtxSize,
    isAppDefaultCtx,
    explicitParallel,
    activeSlots,
    maxPromptBytes,
    maxConcurrency,
    estimatedTotalTokens,
    perSlotTokens: explicitParallel ? Math.floor(effectiveCtxSize / explicitParallel) : null,
    estimatedPerRequestTokens,
  };
}

export function isBenchmarkContextExceededMessage(message: string | null | undefined): boolean {
  return Boolean(message && CONTEXT_EXCEEDED_PATTERN.test(message));
}

export function formatBenchmarkContextAdvisory(
  advisory: BenchmarkContextAdvisory,
  templates: { contextWarningUnified: string; contextWarningSplit: string },
): string {
  const inputLabel = formatInputSize(advisory.maxPromptBytes);
  const template = advisory.explicitParallel ? templates.contextWarningSplit : templates.contextWarningUnified;
  const values: Record<string, string> = {
    ctx: advisory.effectiveCtxSize.toLocaleString(),
    slots: String(advisory.activeSlots),
    perSlot: (advisory.perSlotTokens ?? advisory.effectiveCtxSize).toLocaleString(),
    input: inputLabel,
    concurrency: String(advisory.maxConcurrency),
    estimated: (advisory.explicitParallel ? advisory.estimatedPerRequestTokens : advisory.estimatedTotalTokens).toLocaleString(),
  };
  return template.replace(/\{(\w+)\}/g, (match, key: string) => values[key] ?? match);
}
