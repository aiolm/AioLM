import { isExternalProvider, type ProviderId } from '../../../shared/api/providers';
import type { Locale } from '../../../shared/i18n/i18n';
import { optionRelevanceCopy } from '../../../shared/i18n/optionRelevanceCopy';
import { readStored } from '../../runtimes/schema/optionOrder';

export interface ProviderOptionEntry {
  key: string;
  flags: readonly string[];
  runtimeDefault?: unknown;
}

export interface ProviderOptionIssue {
  key: string;
  message: string;
}

export interface ProviderOptionRelevance {
  hide: boolean;
  hint?: string;
}

const VLLM_POOLING_HINT_KEYS = new Set([
  'speculative_config',
  'reasoning_parser',
  'enable_auto_tool_choice',
  'tool_call_parser',
  'generation_config',
]);

const MLX_KV_QUANT_CHILD_KEYS = new Set([
  'kv_quant_scheme',
  'kv_group_size',
  'quantized_kv_start',
]);

const MLX_KV_BITS_PARENT_KEYS = ['kv_bits', 'kv_key_bits', 'kv_value_bits'] as const;

function unwrapStored(raw: unknown): unknown {
  if (raw === undefined) return undefined;
  const stored = readStored(raw);
  if (!stored || stored.rows.length === 0) return undefined;
  return stored.rows[stored.rows.length - 1]?.[0];
}

function asTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function asBool(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') return true;
    if (normalized === 'false') return false;
  }
  return undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function extraArgsHasFlag(values: Record<string, unknown>, ...flags: string[]): boolean {
  if (!Array.isArray(values.extra_args)) return false;
  return values.extra_args.some(token => {
    if (typeof token !== 'string') return false;
    const [head = ''] = token.trim().split('=', 1);
    const normalized = head.replace(/_/g, '-');
    return flags.includes(normalized);
  });
}

function hasLoraAdapters(values: Record<string, unknown>): boolean {
  const adapters = values.lora_adapters;
  if (adapters === undefined) return false;
  return !Array.isArray(adapters) || adapters.length > 0;
}

function hasNonEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim() !== '';
  return true;
}

/**
 * Computes version-safe conditional visibility and 1-line hints for vLLM and MLX-VLM.
 * Never runs on external/custom providers or when a rule's parent option is absent
 * from the active runtime's schema or probed flags.
 */
export function optionRelevance(
  provider: ProviderId,
  option: { key: string; target?: 'launch' | 'request'; group?: string },
  values: Record<string, unknown>,
  schemaEntries: readonly ProviderOptionEntry[],
  runtimeFlags: readonly string[] | undefined,
  issues: readonly ProviderOptionIssue[],
  locale: Locale,
): ProviderOptionRelevance {
  if (isExternalProvider(provider) || provider === 'llama.cpp') {
    return { hide: false };
  }

  const copy = optionRelevanceCopy[locale];
  const entryMap = new Map(schemaEntries.map(entry => [entry.key, entry]));
  const parentAvailable = (parentKey: string): boolean => {
    const entry = entryMap.get(parentKey);
    if (!entry) return false;
    if (runtimeFlags && entry.flags.length > 0 && !entry.flags.some(flag => runtimeFlags.includes(flag))) {
      return false;
    }
    return true;
  };
  const effectiveValue = (key: string): unknown =>
    values[key] !== undefined ? unwrapStored(values[key]) : entryMap.get(key)?.runtimeDefault;
  const keepVisible = (key: string): boolean =>
    values[key] !== undefined || issues.some(issue => issue.key === key);

  if (provider === 'vllm') {
    if ((option.key === 'max_loras' || option.key === 'max_lora_rank') && parentAvailable('enable_lora')) {
      const loraEnabled =
        asBool(effectiveValue('enable_lora')) === true ||
        hasLoraAdapters(values) ||
        extraArgsHasFlag(values, '--enable-lora');
      if (!loraEnabled) {
        return { hide: !keepVisible(option.key), hint: copy.vllmLoraInactive };
      }
    }

    if (parentAvailable('runner') && asTrimmedString(effectiveValue('runner')) === 'pooling') {
      if (option.target === 'request' || option.group === 'sampling' || VLLM_POOLING_HINT_KEYS.has(option.key)) {
        return { hide: false, hint: copy.vllmPoolingHint };
      }
    }
    return { hide: false };
  }

  if (provider === 'mlx-vlm') {
    const hasKvBitsSchema = parentAvailable('kv_bits');
    const kvQuantActive =
      hasKvBitsSchema &&
      MLX_KV_BITS_PARENT_KEYS.some(parentKey => {
        if (parentKey !== 'kv_bits' && !parentAvailable(parentKey)) return false;
        return hasNonEmptyValue(effectiveValue(parentKey));
      });

    if (MLX_KV_QUANT_CHILD_KEYS.has(option.key) && hasKvBitsSchema && !kvQuantActive) {
      return { hide: !keepVisible(option.key), hint: copy.mlxKvBitsInactive };
    }

    if (option.key === 'kv_group_size' && kvQuantActive) {
      const scheme = asTrimmedString(effectiveValue('kv_quant_scheme')).toLowerCase();
      const kvBitsNum = asFiniteNumber(effectiveValue('kv_bits'));
      const isFractionalBits = kvBitsNum !== undefined && !Number.isInteger(kvBitsNum);
      if (scheme === 'turboquant' || isFractionalBits) {
        return { hide: false, hint: copy.mlxKvGroupSizeHint };
      }
    }

    if (option.key === 'max_kv_size' && kvQuantActive) {
      return { hide: false, hint: copy.mlxMaxKvSizeWithQuantHint };
    }

    if (
      (option.key === 'draft_kind' || option.key === 'draft_block_size') &&
      (!runtimeFlags || runtimeFlags.includes('--draft-model'))
    ) {
      const draftModel = unwrapStored(values.draft_model);
      if (typeof draftModel !== 'string' || !draftModel.trim()) {
        return { hide: false, hint: copy.mlxDraftModelUnsetHint };
      }
    }

    if (option.key === 'thinking_budget' && parentAvailable('enable_thinking')) {
      if (asBool(effectiveValue('enable_thinking')) !== true) {
        return { hide: false, hint: copy.mlxThinkingBudgetHint };
      }
    }
  }

  return { hide: false };
}
