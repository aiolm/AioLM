// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { testConfig } from '@/testing/appStore';
import { configuredContextSize } from './providerChatContext';

describe('configured chat context size', () => {
  it('reads the size each engine is set to and leaves an engine-decided size unknown', () => {
    expect(configuredContextSize({ ...testConfig, active_provider: 'llama.cpp', ctx_size: 8192 })).toBe(8192);
    expect(configuredContextSize({ ...testConfig, active_provider: 'llama.cpp', ctx_size: 8192, runtime_defaults: ['ctx_size'] })).toBeNull();
    expect(configuredContextSize({ ...testConfig, active_provider: 'llama.cpp', ctx_size: 0 })).toBeNull();
    expect(configuredContextSize({ ...testConfig, active_provider: 'vllm', ctx_size: 512, provider_options: { vllm: { max_model_len: 32768 } } })).toBe(32768);
    expect(configuredContextSize({ ...testConfig, active_provider: 'vllm', ctx_size: 512, provider_options: { vllm: {} } })).toBeNull();
    expect(configuredContextSize({ ...testConfig, active_provider: 'vllm', provider_options: { vllm: { max_model_len: -1 } } })).toBeNull();
    expect(configuredContextSize({ ...testConfig, active_provider: 'mlx-vlm', ctx_size: 512, provider_options: { 'mlx-vlm': { max_kv_size: 1024 } } })).toBe(1024);
    expect(configuredContextSize({ ...testConfig, active_provider: 'mlx-vlm', ctx_size: 512, provider_options: { 'mlx-vlm': {} } })).toBeNull();
  });
});
