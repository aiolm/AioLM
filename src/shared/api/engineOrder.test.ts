import { expect, it } from 'vitest';
import { orderedProviderIds, type ProviderDescription, type ProviderId } from './providers';

const entry = (id: ProviderId, engine: string, supported = true): ProviderDescription => ({ id, engine, server: 'synthetic', availability: { supported, detail: '' }, options: [] });

it('orders engines by name whatever way they are installed, with unavailable ones last', () => {
  const catalog = [entry('llama.cpp', 'llama.cpp'), entry('vllm', 'vLLM'), entry('mlx-vlm', 'MLX', false), entry('custom.b', 'beta'), entry('custom.s', 'SGLang')];
  expect(orderedProviderIds(catalog)).toEqual(['custom.b', 'llama.cpp', 'custom.s', 'vllm', 'mlx-vlm']);
});

it('lists installable engines before the catalog loads and keeps a selected engine the catalog dropped', () => {
  expect(orderedProviderIds([])).toEqual(['llama.cpp', 'mlx-vlm', 'vllm']);
  expect(orderedProviderIds([], ['custom.gone'])).toContain('custom.gone');
});
