import type { PerformanceBenchmarkRow } from '../../../shared/api/types';
import { CONCURRENCIES, PROMPT_BYTES } from '../performance/performanceBenchConfig';

export interface PassedConditionGrid {
  promptBytes: number[];
  concurrencies: number[];
  cellCount: number;
}

/**
 * Find the largest Cartesian condition grid (`promptBytes x concurrencies`)
 * whose every cell completed without error in a partial run.
 */
export function largestPassedConditionGrid(
  rows: readonly PerformanceBenchmarkRow[],
  allowedPromptBytes: readonly number[] = PROMPT_BYTES,
  allowedConcurrencies: readonly number[] = CONCURRENCIES,
): PassedConditionGrid | null {
  const passedPairs = new Set<string>();
  const bytesSet = new Set<number>();
  const concSet = new Set<number>();

  for (const row of rows) {
    if (row.error) continue;
    if (!allowedPromptBytes.includes(row.input_bytes) || !allowedConcurrencies.includes(row.concurrency)) continue;
    passedPairs.add(`${row.input_bytes}:${row.concurrency}`);
    bytesSet.add(row.input_bytes);
    concSet.add(row.concurrency);
  }

  if (!passedPairs.size) return null;

  const allBytes = [...bytesSet].sort((a, b) => a - b);
  const allConcs = [...concSet].sort((a, b) => a - b);
  const candidateConcs: number[][] = [];
  if (allConcs.length <= 16) {
    const limit = 1 << allConcs.length;
    for (let mask = 1; mask < limit; mask++) {
      candidateConcs.push(allConcs.filter((_, index) => (mask & (1 << index)) !== 0));
    }
  } else {
    for (let end = 1; end <= allConcs.length; end++) {
      candidateConcs.push(allConcs.slice(0, end));
    }
  }

  let best: PassedConditionGrid | null = null;
  for (const concurrencies of candidateConcs) {
    const promptBytes = allBytes.filter(bytes => concurrencies.every(concurrency => passedPairs.has(`${bytes}:${concurrency}`)));
    if (!promptBytes.length) continue;
    const cellCount = promptBytes.length * concurrencies.length;
    if (
      !best
      || cellCount > best.cellCount
      || (cellCount === best.cellCount && (
        promptBytes.length > best.promptBytes.length
        || (promptBytes.length === best.promptBytes.length && (
          Math.max(...promptBytes) > Math.max(...best.promptBytes)
          || (Math.max(...promptBytes) === Math.max(...best.promptBytes) && Math.max(...concurrencies) > Math.max(...best.concurrencies))
        ))
      ))
    ) {
      best = { promptBytes, concurrencies, cellCount };
    }
  }

  return best;
}

/** Check whether the current setup selection already equals the passed grid. */
export function sameConditionGrid(
  promptBytes: readonly number[],
  concurrencies: readonly number[],
  grid: PassedConditionGrid,
): boolean {
  const sortedBytes = [...promptBytes].sort((a, b) => a - b);
  const sortedConcs = [...concurrencies].sort((a, b) => a - b);
  return sortedBytes.length === grid.promptBytes.length
    && sortedConcs.length === grid.concurrencies.length
    && sortedBytes.every((value, index) => value === grid.promptBytes[index])
    && sortedConcs.every((value, index) => value === grid.concurrencies[index]);
}
