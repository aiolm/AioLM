import type { AppConfig } from '@/shared/api/types';
import { providerOf } from '@/shared/api/providers';

function positive(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * The context size the settings fix for one request, or `null` when the
 * engine decides it: llama.cpp's explicit context size, vLLM's
 * `max_model_len` and mlx-vlm's `max_kv_size`, past which mlx-vlm drops the
 * oldest tokens. Chat prefers what the running engine reports; this is the
 * fallback when it reports nothing.
 */
export function configuredContextSize(cfg?: AppConfig | null): number | null {
  const provider = providerOf(cfg ?? {});
  if (provider === 'llama.cpp') {
    if (cfg?.runtime_defaults?.includes('ctx_size') || cfg?.ctx_size === 0) return null;
    return Math.max(512, cfg?.ctx_size ?? 4096);
  }
  if (provider === 'vllm') return positive(cfg?.provider_options?.vllm?.max_model_len);
  if (provider === 'mlx-vlm') return positive(cfg?.provider_options?.['mlx-vlm']?.max_kv_size);
  return null;
}
