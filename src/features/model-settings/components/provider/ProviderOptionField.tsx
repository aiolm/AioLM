import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type * as api from '@/shared/api';
import { useI18n } from '@/shared/i18n/i18n';
import { providerCopy } from '@/shared/i18n/copy/providerCopy';
import { runtimeOptionsCopy } from '@/shared/i18n/copy/runtimeOptionsCopy';
import { JsonOptionNumberError, parseJsonOption } from '@/shared/runtime/schema/jsonOptionNumbers';
import { CustomSelect } from '@/shared/components/controls/CustomSelect';
import { providerTelemetryCopy } from '../../lib/providerTelemetry';
import { inNumericRange } from '@/shared/api/runtimeHelp';
import { modelSettingsCopy } from '@/shared/i18n/copy/modelSettingsCopy';

export function OptionTools({
  collapsed,
  label,
  children,
}: {
  collapsed: boolean;
  label: string;
  children: ReactNode;
}) {
  return collapsed ? (
    <details className="model-settings-tools">
      <summary>{label}</summary>
      <div className="model-settings-fields">{children}</div>
    </details>
  ) : (
    <>{children}</>
  );
}

export function OptionField({
  option,
  value,
  disabled,
  readOnly = false,
  automaticTelemetry = false,
  hint,
  onChange,
  onInvalid,
}: {
  option: api.ProviderOption;
  value: unknown;
  disabled: boolean;
  readOnly?: boolean;
  automaticTelemetry?: boolean;
  hint?: string;
  onChange: (value: unknown) => void;
  onInvalid: (key: string, invalid: boolean) => void;
}) {
  const { locale } = useI18n();
  const copy = providerCopy[locale];
  let text: string | undefined = '';
  if (value !== undefined) {
    if (option.kind.type === 'json' || typeof value === 'object') {
      text = JSON.stringify(value, null, 2);
    } else {
      switch (typeof value) {
        case 'string':
        case 'number':
        case 'bigint':
        case 'boolean':
        case 'symbol':
        case 'function':
          text = String(value);
      }
    }
  }
  const [draft, setDraft] = useState(text);
  const [invalid, setInvalid] = useState(false);
  const [jsonNumberError, setJsonNumberError] = useState(false);
  const saved = useRef({ text, key: option.key });
  const invalidRef = useRef(false);
  const errorId = useId();
  const controlId = useId();
  const selection = ['flag', 'toggle', 'choice'].includes(option.kind.type);

  useEffect(() => {
    // The initial state already contains the saved value. A late first effect
    // or a new validation listener must not replace an edit made meanwhile.
    if (saved.current.text !== text || saved.current.key !== option.key) {
      saved.current = { text, key: option.key };
      setDraft(text);
      setInvalid(false);
      setJsonNumberError(false);
      invalidRef.current = false;
    }
    onInvalid(`provider:${option.key}`, invalidRef.current);
    return () => onInvalid(`provider:${option.key}`, false);
  }, [text, option.key, onInvalid]);

  const edit = (nextText: string) => {
    setDraft(nextText);
    setJsonNumberError(false);
    if (!nextText.trim()) {
      invalidRef.current = false;
      setInvalid(false);
      onInvalid(`provider:${option.key}`, false);
      onChange(undefined);
      return;
    }
    try {
      let parsed: unknown = nextText;
      if (option.kind.type === 'json') parsed = parseJsonOption(nextText);
      if (['integer', 'number'].includes(option.kind.type)) {
        parsed = Number(nextText);
        if (
          typeof parsed !== 'number' ||
          !inNumericRange(parsed, option.kind) ||
          (option.kind.type === 'integer' && !Number.isSafeInteger(parsed)) ||
          (option.kind.choices?.length && !option.kind.choices.includes(parsed))
        ) {
          throw new Error('range');
        }
      }
      invalidRef.current = false;
      setInvalid(false);
      onInvalid(`provider:${option.key}`, false);
      onChange(parsed);
    } catch (cause) {
      invalidRef.current = true;
      setInvalid(true);
      setJsonNumberError(cause instanceof JsonOptionNumberError);
      onInvalid(`provider:${option.key}`, true);
    }
  };

  const label = <code className="schema-option__name">{option.flag ?? option.key}</code>;

  return (
    <div
      className={`model-settings-provider-option schema-option${
        option.kind.type === 'json' || option.kind.type === 'path' ? ' schema-option-grid__wide' : ''
      }`}
    >
      <div className="schema-option__info">
        {selection ? <span>{label}</span> : <label htmlFor={controlId}>{label}</label>}
        <ul className="schema-option__facts-list">
          {option.target === 'request' && <li className="schema-option__fact">{copy.request}</li>}
          <li className="schema-option__fact">{copy.inherit}: {option.runtime_default ?? copy.modelDefault}</li>
        </ul>
        {option.help && <p className="app-section-hint">{option.help}</p>}
        {hint && <small className="tuning-option-inactive-note">{hint}</small>}
        {automaticTelemetry && <small>{providerTelemetryCopy[locale].hint}</small>}
        {readOnly && <small>{modelSettingsCopy[locale].benchmarkRequest}</small>}
        {readOnly && value !== undefined && (
          <button
            type="button"
            className="app-button app-button--secondary"
            disabled={disabled}
            onClick={() => onChange(undefined)}
          >
            {runtimeOptionsCopy[locale].useDefault}
          </button>
        )}
      </div>
      <div className="schema-option__control">
        {selection ? (
          <CustomSelect
            ariaLabel={option.flag ?? option.key}
            disabled={disabled || readOnly}
            value={text}
            onChange={(selected) =>
              onChange(
                selected === ''
                  ? undefined
                  : ['flag', 'toggle'].includes(option.kind.type)
                    ? selected === 'true'
                    : selected,
              )
            }
            options={[
              {
                value: '',
                label: automaticTelemetry ? providerTelemetryCopy[locale].automatic : copy.inherit,
              },
              ...(option.kind.choices ?? ['true', 'false']).map((choice) => ({
                value: String(choice),
                label: String(choice),
              })),
            ]}
          />
        ) : option.kind.type === 'json' ? (
          <textarea
            id={controlId}
            className="app-textarea"
            disabled={disabled || readOnly}
            value={draft}
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? errorId : undefined}
            onChange={(event) => edit(event.target.value)}
          />
        ) : (
          <input
            id={controlId}
            className="app-input"
            disabled={disabled || readOnly}
            value={draft}
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? errorId : undefined}
            inputMode={['integer', 'number'].includes(option.kind.type) ? 'decimal' : 'text'}
            onChange={(event) => edit(event.target.value)}
          />
        )}
        {invalid && (
          <span id={errorId} role="alert" className="text-danger">
            {jsonNumberError ? runtimeOptionsCopy[locale].jsonNumberRange : copy.invalid}
          </span>
        )}
      </div>
    </div>
  );
}
