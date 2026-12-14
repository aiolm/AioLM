import { useRef, type ChangeEvent, type FocusEvent, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { useI18n } from '@/shared/i18n/i18n';
import { executionText } from '@/shared/i18n/copy/executionCopy';
import { TuningOptionLabel } from './TuningOptionMetadata';
import { formatAcceptedRange } from '@/shared/config/tuning/acceptedRange';

export interface TuningSliderFieldDescriptor {
  key?: string;
  label: string;
  min: number;
  max: number;
  step: number;
  hint?: string;
  labelExtra?: ReactNode;
  valueMeta?: ReactNode;
}

export interface TuningSliderFieldProps {
  /** Optional field metadata keeps the control convenient for catalog-backed fields. */
  field?: TuningSliderFieldDescriptor;
  /** Explicit values are useful for controls that are not in tuningFields.ts. */
  id?: string;
  optionKey?: string;
  label?: string;
  min?: number;
  max?: number;
  /** Upper end of the slider when lower than `max`; typing still accepts up to `max`. */
  sliderMax?: number;
  step?: number;
  minExclusive?: boolean;
  excludedValues?: readonly number[];
  allowZero?: boolean;
  hint?: string;
  value: string;
  disabled?: boolean;
  onChange: (value: string) => void;
  onCommit: (value: string) => void | Promise<void>;
  labelExtra?: ReactNode;
  valueMeta?: ReactNode;
  /** Field-scoped action, such as reset, kept in this field's title row. */
  headerAction?: ReactNode;
}

function finiteValue(value: string, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * A range input paired with a text-friendly numeric input.  The text input is
 * deliberately controlled by the caller so intermediate values such as `-`
 * remain editable; the range falls back to the nearest valid endpoint until a
 * completed value is entered.
 */
export default function TuningSliderField({
  field,
  id,
  optionKey,
  label,
  min,
  max,
  sliderMax,
  step,
  minExclusive = false,
  excludedValues,
  allowZero = false,
  hint,
  value,
  disabled = false,
  onChange,
  onCommit,
  labelExtra,
  valueMeta,
  headerAction,
}: TuningSliderFieldProps) {
  const { locale } = useI18n();
  const resolvedLabel = label ?? field?.label ?? field?.key ?? "Value";
  const resolvedMin = min ?? field?.min ?? 0;
  const resolvedMax = max ?? field?.max ?? 100;
  const rangeMax = Math.min(resolvedMax, sliderMax ?? resolvedMax);
  const resolvedStep = step ?? field?.step ?? 1;
  const inputId = id ?? `tuning-${field?.key ?? "value"}`;
  const labelId = `${inputId}-label`;
  const resolvedHint = hint ?? field?.hint;
  const hintId = resolvedHint ? `${inputId}-hint` : undefined;
  const rangeValue = Math.min(rangeMax, Math.max(resolvedMin, finiteValue(value, resolvedMin)));
  const invalid = !value.trim() || !Number.isFinite(Number(value)) || (resolvedStep >= 1 && !Number.isInteger(Number(value))) || (!(allowZero && Number(value) === 0) && (minExclusive ? Number(value) <= resolvedMin : Number(value) < resolvedMin)) || Number(value) > resolvedMax || excludedValues?.includes(Number(value));
  const errorId = `${inputId}-error`;
  const pendingValue = useRef<string | null>(null);

  const commit = (event: FocusEvent<HTMLInputElement> | PointerEvent<HTMLInputElement>) => {
    if (pendingValue.current === null || pendingValue.current !== event.currentTarget.value) return;
    pendingValue.current = null;
    const pending = onCommit(event.currentTarget.value);
    if (pending) {
      void pending.catch((error: unknown) => {
        console.error("Tuning value could not be committed", error);
      });
    }
  };

  const commitOnEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.currentTarget.blur();
    }
  };

  const update = (event: ChangeEvent<HTMLInputElement>) => {
    pendingValue.current = event.currentTarget.value;
    onChange(event.currentTarget.value);
  };

  return (
    <div className="tuning-slider-field">
      <div className="tuning-slider-field__header">
        <div className="tuning-slider-field__label-wrap">
          <label id={labelId} htmlFor={inputId} className="tuning-slider-field__label">{optionKey ? <TuningOptionLabel fieldKey={optionKey} label={resolvedLabel} /> : resolvedLabel}</label>
          {labelExtra}
          {valueMeta}
        </div>
      </div>
      <div className="tuning-slider-field__controls">
        <input
          id={`${inputId}-range`}
          type="range"
          min={resolvedMin}
          max={rangeMax}
          step={resolvedStep}
          value={rangeValue}
          onChange={update}
          onBlur={commit}
          onPointerUp={commit}
          onKeyDown={commitOnEnter}
          disabled={disabled}
          aria-labelledby={labelId}
          aria-describedby={hintId}
          className="tuning-slider-field__range"
        />
        <input
          id={inputId}
          type="number"
          inputMode={resolvedStep < 1 ? "decimal" : "numeric"}
          value={value}
          min={allowZero ? 0 : resolvedMin}
          max={resolvedMax}
          step={resolvedStep >= 1 ? 1 : "any"}
          onChange={update}
          onBlur={commit}
          onKeyDown={commitOnEnter}
          disabled={disabled}
          aria-labelledby={labelId}
          aria-invalid={invalid || undefined}
          aria-describedby={[hintId, invalid ? errorId : undefined].filter(Boolean).join(' ') || undefined}
          className="tuning-slider-field__number app-input"
        />
      </div>
      {headerAction && <div className="tuning-slider-field__action">{headerAction}</div>}
      {resolvedHint && <span id={hintId} className="tuning-slider-field__hint">{resolvedHint}</span>}
      {invalid && <span id={errorId} className="text-error" role="alert">{executionText[locale].invalidNumber} ({formatAcceptedRange({ min: resolvedMin, max: resolvedMax, allowZero, minExclusive, excludedValues })})</span>}
    </div>
  );
}

export { TuningSliderField };
