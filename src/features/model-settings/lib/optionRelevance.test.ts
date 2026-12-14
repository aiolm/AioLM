import { describe, expect, it } from 'vitest';
import { optionRelevance, type ProviderOptionEntry } from './optionRelevance';

const vllmSchema: ProviderOptionEntry[] = [
  { key: 'runner', flags: ['--runner'], runtimeDefault: 'auto' },
  { key: 'enable_lora', flags: ['--enable-lora'], runtimeDefault: 'false' },
  { key: 'max_loras', flags: ['--max-loras'], runtimeDefault: '1' },
  { key: 'max_lora_rank', flags: ['--max-lora-rank'], runtimeDefault: '16' },
  { key: 'reasoning_parser', flags: ['--reasoning-parser'] },
  { key: 'temperature', flags: [] },
];

const mlxSchema: ProviderOptionEntry[] = [
  { key: 'max_kv_size', flags: ['--max-kv-size'] },
  { key: 'kv_bits', flags: ['--kv-bits'] },
  { key: 'kv_quant_scheme', flags: ['--kv-quant-scheme'] },
  { key: 'kv_group_size', flags: ['--kv-group-size'] },
  { key: 'quantized_kv_start', flags: ['--quantized-kv-start'] },
  { key: 'enable_thinking', flags: ['--enable-thinking'] },
  { key: 'thinking_budget', flags: ['--thinking-budget'] },
  { key: 'draft_kind', flags: ['--draft-kind'] },
  { key: 'draft_block_size', flags: ['--draft-block-size'] },
];

describe('provider optionRelevance', () => {
  it('hides vLLM LoRA sizing fields until LoRA is enabled or saved, and respects runtime support', () => {
    const hiddenLora = optionRelevance('vllm', { key: 'max_loras', target: 'launch', group: 'lora' }, {}, vllmSchema, ['--enable-lora', '--max-loras'], [], 'en');
    expect(hiddenLora.hide).toBe(true);
    expect(hiddenLora.hint).toContain('--enable-lora');
    expect(optionRelevance('vllm', { key: 'max_loras', target: 'launch', group: 'lora' }, { lora_adapters: [{ name: 'a', path: 'models/a' }] }, vllmSchema, undefined, [], 'en')).toEqual({
      hide: false,
    });
    const savedLoraRank = optionRelevance('vllm', { key: 'max_lora_rank', target: 'launch', group: 'lora' }, { max_lora_rank: 64 }, vllmSchema, undefined, [], 'en');
    expect(savedLoraRank.hide).toBe(false);
    expect(savedLoraRank.hint).toContain('--enable-lora');
    expect(optionRelevance('vllm', { key: 'max_loras', target: 'launch', group: 'lora' }, { extra_args: ['--enable-lora'] }, vllmSchema, undefined, [], 'en')).toEqual({
      hide: false,
    });
    expect(optionRelevance('vllm', { key: 'max_loras', target: 'launch', group: 'lora' }, {}, vllmSchema, ['--max-loras'], [], 'en')).toEqual({
      hide: false,
    });
    expect(optionRelevance('vllm', { key: 'max_loras', target: 'launch', group: 'lora' }, {}, vllmSchema, undefined, [{ key: 'max_loras', message: 'invalid' }], 'en').hide).toBe(false);
    expect(optionRelevance('vllm', { key: 'temperature', target: 'request', group: 'sampling' }, { runner: 'pooling' }, vllmSchema, undefined, [], 'en').hint).toContain('pooling');
    expect(optionRelevance('vllm', { key: 'reasoning_parser', target: 'launch', group: 'reasoning' }, { runner: 'pooling' }, vllmSchema, undefined, [], 'en').hint).toContain('pooling');
  });

  it('handles MLX KV quantization, turboquant, draft_model, thinking_budget, and custom providers', () => {
    expect(optionRelevance('mlx-vlm', { key: 'kv_group_size', target: 'launch', group: 'memory' }, {}, mlxSchema, undefined, [], 'en').hide).toBe(true);
    const savedScheme = optionRelevance('mlx-vlm', { key: 'kv_quant_scheme', target: 'launch', group: 'memory' }, { kv_quant_scheme: 'turboquant' }, mlxSchema, undefined, [], 'en');
    expect(savedScheme.hide).toBe(false);
    expect(savedScheme.hint).toContain('--kv-bits');

    // Multi-occurrence stored format unwrapping.
    const maxKvWithQuant = optionRelevance('mlx-vlm', { key: 'max_kv_size', target: 'launch', group: 'context' }, { kv_bits: { occurrences: [[4]], spelling: null } }, mlxSchema, undefined, [], 'en');
    expect(maxKvWithQuant.hide).toBe(false);
    expect(maxKvWithQuant.hint).toContain('--max-kv-size');
    expect(optionRelevance('mlx-vlm', { key: 'kv_group_size', target: 'launch', group: 'memory' }, { kv_bits: 3.5 }, mlxSchema, undefined, [], 'en').hint).toContain('uniform');
    expect(optionRelevance('mlx-vlm', { key: 'kv_group_size', target: 'launch', group: 'memory' }, { kv_bits: 4, kv_quant_scheme: 'turboquant' }, mlxSchema, undefined, [], 'en').hint).toContain('TurboQuant');
    expect(optionRelevance('mlx-vlm', { key: 'draft_kind', target: 'launch', group: 'speculative' }, {}, mlxSchema, ['--draft-model', '--draft-kind'], [], 'en').hint).toContain('draft model');
    expect(optionRelevance('mlx-vlm', { key: 'draft_kind', target: 'launch', group: 'speculative' }, { draft_model: 'models/draft' }, mlxSchema, ['--draft-model', '--draft-kind'], [], 'en')).toEqual({
      hide: false,
    });
    expect(optionRelevance('mlx-vlm', { key: 'thinking_budget', target: 'launch', group: 'reasoning' }, {}, mlxSchema, undefined, [], 'en').hint).toContain('thinking');

    // External/custom providers never hide or hint.
    expect(optionRelevance('custom.example', { key: 'max_loras', target: 'launch', group: 'lora' }, {}, vllmSchema, undefined, [], 'en')).toEqual({
      hide: false,
    });
  });
});
