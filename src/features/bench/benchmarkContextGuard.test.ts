import { describe, expect, it } from 'vitest';
import { testConfig } from '../../testing/appStore';
import {
  benchmarkContextAdvisory,
  formatBenchmarkContextAdvisory,
  isBenchmarkContextExceededMessage,
} from './benchmarkContextGuard';

describe('benchmarkContextGuard', () => {
  it('flags default 4096 context when 16K concurrent requests exceed shared KV pool', () => {
    const cfg = { ...testConfig, runtime_defaults: ['ctx_size', 'parallel'] };
    const advisory = benchmarkContextAdvisory(cfg, [4096, 16384], [1, 2, 4]);
    expect(advisory).toEqual({
      effectiveCtxSize: 4096,
      isAppDefaultCtx: true,
      explicitParallel: null,
      activeSlots: 4,
      maxPromptBytes: 16384,
      maxConcurrency: 4,
      estimatedTotalTokens: (4096 + 128) * 4,
      perSlotTokens: null,
      estimatedPerRequestTokens: 4096 + 128,
    });
  });

  it('flags explicit 16384 context at c4 under unified KV sharing and clears at 32768', () => {
    const tight = benchmarkContextAdvisory(
      { ...testConfig, ctx_size: 16384, runtime_defaults: ['parallel'] },
      [16384],
      [4],
    );
    expect(tight).not.toBeNull();
    expect(tight?.estimatedTotalTokens).toBe((4096 + 128) * 4);

    const enough = benchmarkContextAdvisory(
      { ...testConfig, ctx_size: 32768, runtime_defaults: ['parallel'] },
      [16384],
      [4],
    );
    expect(enough).toBeNull();
  });

  it('respects ctx_size 0 (model training context), explicit parallel=1 vs 4, and non-llama providers', () => {
    expect(
      benchmarkContextAdvisory({ ...testConfig, ctx_size: 0, runtime_defaults: [] }, [16384], [4]),
    ).toBeNull();

    const singleSlot = benchmarkContextAdvisory(
      { ...testConfig, ctx_size: 8192, parallel: 1, runtime_defaults: [] },
      [16384],
      [4],
    );
    expect(singleSlot).toBeNull();

    const fourSplitSlots = benchmarkContextAdvisory(
      { ...testConfig, ctx_size: 8192, parallel: 4, runtime_defaults: [] },
      [16384],
      [4],
    );
    expect(fourSplitSlots).toMatchObject({
      effectiveCtxSize: 8192,
      explicitParallel: 4,
      activeSlots: 4,
      perSlotTokens: 2048,
      estimatedPerRequestTokens: 4224,
    });

    expect(
      benchmarkContextAdvisory(
        { ...testConfig, active_provider: 'vllm', ctx_size: 4096, runtime_defaults: [] },
        [16384],
        [4],
      ),
    ).toBeNull();

    expect(
      benchmarkContextAdvisory(
        { ...testConfig, ctx_size: undefined as unknown as number, runtime_defaults: [] },
        [16384],
        [4],
      ),
    ).toBeNull();
  });

  it('formats unified and split context warnings and matches runtime overflow messages', () => {
    const cfg = { ...testConfig, ctx_size: 8192, parallel: 4, runtime_defaults: [] };
    const advisory = benchmarkContextAdvisory(cfg, [16384], [4])!;
    const formatted = formatBenchmarkContextAdvisory(advisory, {
      contextWarningUnified: 'unified:{ctx}:{slots}:{input}:{concurrency}:{estimated}',
      contextWarningSplit: 'split:{ctx}:{slots}:{perSlot}:{input}:{estimated}',
    });
    expect(formatted).toBe('split:8,192:4:2,048:16K:4,224');

    expect(
      isBenchmarkContextExceededMessage(
        'point b16384/c4/o128, repetition 1: runtime returned a completion error: Context size has been exceeded.',
      ),
    ).toBe(true);
    expect(
      isBenchmarkContextExceededMessage(
        'benchmark HTTP 400: request (7684 tokens) exceeds the available context size (128 tokens)',
      ),
    ).toBe(true);
    expect(isBenchmarkContextExceededMessage('runtime returned an SSE error event: slot busy')).toBe(false);
  });
});
