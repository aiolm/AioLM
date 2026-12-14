// Model labels for saved benchmark runs. Kept apart from the record store and
// the report builder, which both use them, so neither imports the other.
import type { PerformanceBenchmarkRecord } from '@/shared/api/benchmarkHistory.ts';
import { modelDisplayName, normalizeDisplayText } from '@/shared/lib/displayPaths.ts';

/** New exports use only the private label frozen with the run, never a live presentation lookup. */
export function recordedBenchmarkModelLabel(record: PerformanceBenchmarkRecord): string {
  return record.result.provenance?.recorded_model_label ?? '';
}

/** UI-only fallback from the run's saved local selection, not current model files or metadata. */
export function benchmarkHistoryModelLabel(record: PerformanceBenchmarkRecord): string {
  // Records frozen before part suffixes were grouped still carry the first part's name.
  const recorded = recordedBenchmarkModelLabel(record);
  return normalizeDisplayText(modelDisplayName(recorded || record.model));
}
