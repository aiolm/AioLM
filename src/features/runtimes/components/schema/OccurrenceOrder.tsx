import FeedbackBanner from '@/shared/components/feedback/FeedbackBanner';
import { useI18n } from '@/shared/i18n/i18n';
import { runtimeOptionsCopy } from '@/shared/i18n/copy/runtimeOptionsCopy';
import { ORDER_KEY, readOrder } from '@/shared/runtime/schema/optionOrder';

/** Recovery for a saved command-line order this app cannot read, which blocks
 * launch. A readable order needs no controls here: it follows the pasted
 * command's order, and the launch preview shows the result. */
export function OccurrenceOrder({ values, disabled = false, onChange }: {
  values: Record<string, unknown>; disabled?: boolean; onChange: (next: Record<string, unknown>) => void;
}) {
  const { locale } = useI18n();
  const copy = runtimeOptionsCopy[locale];
  const state = readOrder(values);
  if (state.ok) return null;
  return (
    <FeedbackBanner
      tone="error"
      title={copy.orderInvalid}
      action={{
        label: copy.discardOrder,
        disabled,
        onClick: () => { const next = { ...values }; delete next[ORDER_KEY]; onChange(next); },
      }}
    >
      <code className="runtime-occurrence-error">{state.error}</code>
    </FeedbackBanner>
  );
}
