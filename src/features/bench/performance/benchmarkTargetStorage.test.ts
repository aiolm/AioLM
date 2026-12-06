import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BENCHMARK_TARGET_KEY,
  readBenchmarkTargetSelection,
  saveBenchmarkTargetSelection,
  type BenchmarkTargetSelection,
} from './benchmarkTargetStorage';

describe('benchmarkTargetStorage', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('returns null for empty, malformed, mismatched-version, or empty-target entries', () => {
    expect(readBenchmarkTargetSelection()).toBeNull();

    localStorage.setItem(BENCHMARK_TARGET_KEY, '{not-json');
    expect(readBenchmarkTargetSelection()).toBeNull();

    localStorage.setItem(
      BENCHMARK_TARGET_KEY,
      JSON.stringify({
        version: 2,
        selection: {
          runtime: { active_provider: 'llama.cpp', active_backend: 'cpu', active_build: 'b1' },
        },
      }),
    );
    expect(readBenchmarkTargetSelection()).toBeNull();

    localStorage.setItem(
      BENCHMARK_TARGET_KEY,
      JSON.stringify({
        version: 1,
        selection: {
          runtime: { active_provider: 'llama.cpp', active_backend: '', active_build: '' },
          application: { model: '   ', settings: {}, system_prompt: '' },
          temporary: true,
        },
      }),
    );
    expect(readBenchmarkTargetSelection()).toBeNull();
  });

  it('round-trips a valid selection while stripping unknown runtime keys and invalid optional metadata', () => {
    const selection: BenchmarkTargetSelection = {
      runtime: {
        active_provider: 'llama.cpp',
        active_backend: 'vulkan',
        active_build: 'b200',
      },
      application: {
        provider: 'llama.cpp',
        model: 'models/test.gguf',
        profile_id: 'profile-fast',
        profile_name: 'Fast',
        profile_revision: 3,
        settings: { ngl: 32, ctx_size: 8192 },
        system_prompt: 'Be concise.',
      },
      temporary: true,
    };

    saveBenchmarkTargetSelection(selection);
    expect(readBenchmarkTargetSelection()).toEqual(selection);

    localStorage.setItem(
      BENCHMARK_TARGET_KEY,
      JSON.stringify({
        version: 1,
        selection: {
          runtime: {
            active_provider: 'vllm',
            active_runtime: 'rt-1',
            unknown_key: 'ignored',
          },
          application: {
            provider: 'invalid-provider',
            model: 'models/vllm-model',
            profile_id: 'profile-vllm',
            profile_revision: -5,
            settings: { provider_options: { vllm: { max_model_len: 4096 } } },
            system_prompt: '',
          },
        },
      }),
    );
    expect(readBenchmarkTargetSelection()).toEqual({
      runtime: { active_provider: 'vllm', active_runtime: 'rt-1' },
      application: {
        model: 'models/vllm-model',
        profile_id: 'profile-vllm',
        settings: { provider_options: { vllm: { max_model_len: 4096 } } },
        system_prompt: '',
      },
      temporary: false,
    });
  });

  it('clears storage when saved with null and handles storage errors gracefully', () => {
    saveBenchmarkTargetSelection({
      runtime: { active_provider: 'llama.cpp', active_backend: 'cpu', active_build: 'b1' },
    });
    expect(localStorage.getItem(BENCHMARK_TARGET_KEY)).not.toBeNull();

    saveBenchmarkTargetSelection(null);
    expect(localStorage.getItem(BENCHMARK_TARGET_KEY)).toBeNull();

    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage read failed');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage write failed');
    });

    expect(readBenchmarkTargetSelection()).toBeNull();
    expect(() =>
      saveBenchmarkTargetSelection({
        runtime: { active_provider: 'llama.cpp', active_backend: 'cpu', active_build: 'b1' },
      }),
    ).not.toThrow();
  });
});
