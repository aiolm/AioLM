import { describe, expect, it } from 'vitest';
import type { PerformanceBenchmarkRow } from '../../../shared/api/types';
import { defined } from '../../../testing/assertDefined';
import { servingBenchmark } from '../../../testing/servingBenchmark';
import { largestPassedConditionGrid, sameConditionGrid } from './benchmarkPassedGrid';

function row(input_bytes: number, concurrency: number, error?: string): PerformanceBenchmarkRow {
  return {
    ...defined(servingBenchmark().result.rows[0]),
    id: `${input_bytes}/${concurrency}/1`,
    input_bytes,
    concurrency,
    repetition: 1,
    max_output_tokens: 128,
    finish_reasons: Array.from({ length: concurrency }, () => 'stop' as const),
    input_sha256_by_request: Array.from({ length: concurrency }, () => '0'.repeat(64)),
    ...(error ? { error } : {}),
  };
}

describe('benchmarkPassedGrid', () => {
  it('returns null for empty or all-failed rows', () => {
    expect(largestPassedConditionGrid([])).toBeNull();
    expect(largestPassedConditionGrid([row(4096, 1, 'runtime error')])).toBeNull();
  });

  it('finds the largest passed Cartesian grid without naive union of failed combinations', () => {
    const partialRows = [
      row(4096, 1),
      row(4096, 2),
      row(4096, 4),
      row(16384, 1),
    ];
    expect(largestPassedConditionGrid(partialRows)).toEqual({
      promptBytes: [4096],
      concurrencies: [1, 2, 4],
      cellCount: 3,
    });
  });

  it('selects a wider rectangular grid when it covers more passed cells', () => {
    const partialRows = [
      row(1024, 1),
      row(1024, 2),
      row(1024, 4),
      row(4096, 1),
      row(4096, 2),
    ];
    expect(largestPassedConditionGrid(partialRows)).toEqual({
      promptBytes: [1024, 4096],
      concurrencies: [1, 2],
      cellCount: 4,
    });
  });

  it('breaks ties by preferring more distinct input sizes, then larger sizes', () => {
    const rows = [
      row(4096, 1),
      row(4096, 2),
      row(16384, 1),
    ];
    expect(largestPassedConditionGrid(rows)).toEqual({
      promptBytes: [4096, 16384],
      concurrencies: [1],
      cellCount: 2,
    });
  });

  it('ignores non-selectable sizes or concurrencies and checks grid equality order-independently', () => {
    const grid = largestPassedConditionGrid([
      row(2048, 1),
      row(1024, 3),
      row(4096, 2),
      row(4096, 1),
    ]);
    expect(grid).toEqual({
      promptBytes: [4096],
      concurrencies: [1, 2],
      cellCount: 2,
    });
    expect(sameConditionGrid([4096], [2, 1], grid!)).toBe(true);
    expect(sameConditionGrid([4096, 1024], [1, 2], grid!)).toBe(false);
  });
});
