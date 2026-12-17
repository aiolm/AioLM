// Model labels for saved benchmark runs. Kept apart from the record store and
// the report builder, which both use them, so neither imports the other.
import type { PerformanceBenchmarkRecord } from '@/shared/api/benchmarkHistory.ts';
import { modelDisplayName, normalizeDisplayText } from '@/shared/lib/displayPaths.ts';

/** New exports use only the private label frozen with the run, never a live presentation lookup. */
export function recordedBenchmarkModelLabel(record: PerformanceBenchmarkRecord): string {
  return record.result.provenance?.recorded_model_label ?? '';
}

type GgufIdentity = {
  name?: string | null;
  architecture?: string | null;
  size_label?: string | null;
  quantization?: string | null;
};

const escapePattern = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whether `text` already spells out `token` as a whole word ("8B" in "Qwen3 8B", not in "Qwen3 18B"). */
const mentions = (text: string, token: string) =>
  new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapePattern(token)}(?:$|[^\\p{L}\\p{N}])`, 'iu').test(text);

/**
 * The GGUF model name with only the metadata it does not already spell out.
 * A name such as "Qwen3 8B" carries its architecture and size, so listing them
 * again read as noise; the quantization usually remains. Without a name the
 * remaining fields stand in for it.
 */
export function ggufModelName(metadata: GgufIdentity | null | undefined): { name: string; qualifiers: string[] } | null {
  const name = metadata?.name?.trim() ?? '';
  const fields: string[] = [];
  for (const raw of [metadata?.architecture, metadata?.size_label, metadata?.quantization]) {
    const value = raw?.trim() ?? '';
    if (!value || (name && mentions(name, value))) continue;
    if (!fields.some(field => field.toLowerCase() === value.toLowerCase())) fields.push(value);
  }
  if (name) return { name, qualifiers: fields };
  const [first, ...rest] = fields;
  return first ? { name: first, qualifiers: rest } : null;
}

/** UI-only fallback from the run's saved local selection, not current model files or metadata. */
export function benchmarkHistoryModelLabel(record: PerformanceBenchmarkRecord): string {
  // Records frozen before part suffixes were grouped still carry the first part's name.
  const recorded = recordedBenchmarkModelLabel(record);
  return normalizeDisplayText(modelDisplayName(recorded || record.model));
}
