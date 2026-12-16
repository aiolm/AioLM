import { useId } from 'react';
import type { FactConflict, MetadataView, OptionSchema } from '@/shared/api/runtimeHelp';
import { useI18n } from '@/shared/i18n/i18n';
import { runtimeOptionsCopy } from '@/shared/i18n/copy/runtimeOptionsCopy';
import FeedbackBanner from '@/shared/components/feedback/FeedbackBanner';

type Copy = (typeof runtimeOptionsCopy)['en'];

function shown(value: unknown): string {
  if (value === null || value === undefined) return '—';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function fieldLabel(field: string, copy: Copy): string {
  const label = (copy as Record<string, string>)[`field_${field}`];
  return label ?? field;
}

/** Facts that describe syntax or handling, never a value an option holds. */
const VALUE_FREE = new Set(['reserved', 'arity', 'kind', 'key', 'target', 'repeatable', 'unit', 'restart_required', 'sensitive', 'local_path']);

/** A difference about an option declared or documented secret. */
function secret(conflict: FactConflict, schema?: OptionSchema): boolean {
  const option = schema?.options.find(item => item.key === conflict.key);
  const sensitive = option?.sensitive;
  const declared = conflict.declared as { sensitive?: unknown } | null;
  return (sensitive?.certainty !== 'unknown' && sensitive?.value === true)
    || (typeof declared === 'object' && declared !== null && declared.sensitive === true);
}

/** Declared option facts that differ from the reviewed help, with the
 * declaration's provenance, which side the schema uses and whether a saved
 * value is refused. Shown at help review, registration and in settings.
 * Value literals of secret options (defaults, choices) are never shown. */
export default function RuntimeFactDifferences({ conflicts = [], metadata, schema }: {
  conflicts?: FactConflict[];
  metadata?: MetadataView | null;
  /** The schema the differences describe, for recognising secret options. */
  schema?: OptionSchema;
}) {
  const { locale } = useI18n();
  const copy = runtimeOptionsCopy[locale];
  const id = useId();
  const all = [...conflicts, ...(metadata?.conflicts ?? [])];
  const describe = metadata && (!metadata.builtin || metadata.error);
  if (!describe && all.length === 0) return null;
  const value = (conflict: FactConflict, literal: unknown) =>
    (secret(conflict, schema) && !VALUE_FREE.has(conflict.field) && literal !== null && literal !== undefined ? '•••' : shown(literal));
  return (
    <section className="runtime-fact-section mt-3" aria-labelledby={`${id}-title`}>
      <h4 id={`${id}-title`}>{copy.differencesTitle}</h4>
      {describe && (
        <div className="runtime-fact-header">
          <span>{copy.metadataFrom}: {copy.sourceAdapter} {metadata.adapter} ({metadata.revision})</span>
          {metadata.builtin && <span>{copy.builtinMetadata}</span>}
          <span>{metadata.applied.length} {copy.metadataApplied}</span>
        </div>
      )}
      {metadata?.error && <FeedbackBanner tone="warning">{metadata.error}</FeedbackBanner>}
      {all.length > 0 && <p className="app-section-hint">{copy.differencesHint}</p>}
      {all.length > 0 && (
        <ul className="runtime-fact-list">
          {all.map((conflict, index) => (
            <li key={`${conflict.flag || conflict.positional}:${conflict.field}:${index}`} className="runtime-fact-item">
              <div className="runtime-fact-item__head">
                <code>{conflict.flag || conflict.positional || conflict.key}</code>
                <span className="runtime-fact-item__field">{fieldLabel(conflict.field, copy)}</span>
              </div>
              <div className="runtime-fact-item__values">
                <span>{copy.sourceHelp}: {value(conflict, conflict.observed)}</span>
                <span>{conflict.declared_by}: {value(conflict, conflict.declared)}</span>
              </div>
              <div className="runtime-fact-item__meta">
                <span>{conflict.applies === 'observed' ? copy.appliesObserved : copy.appliesDeclared}</span>
                {conflict.blocking && <span className="runtime-fact-item__blocking">{copy.blocksLaunch}</span>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
