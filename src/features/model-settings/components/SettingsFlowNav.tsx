import type { ReactNode } from 'react';
import { useI18n } from '@/shared/i18n/i18n';
import Icon from '@/shared/components/display/Icon';
import { settingsFlowCopy } from '@/shared/i18n/copy/settingsFlowCopy';

export type SettingsStep = 'runtime' | 'profile' | 'model' | 'options';

export default function SettingsFlowNav({ step, runtime, profile, model, canProfile, canModel, canOptions, disabled, onSelect }: {
  step: SettingsStep; runtime: ReactNode; profile: string; model: ReactNode; canProfile: boolean; canModel: boolean; canOptions: boolean;
  disabled: boolean; onSelect: (step: SettingsStep) => void;
}) {
  const { locale } = useI18n(); const copy = settingsFlowCopy[locale];
  const steps = ['runtime', 'profile', 'model', 'options'] as const;
  return <nav className="model-settings-flow" aria-label={copy.journey}>
    <ol>{steps.map((value, index) => {
      const summary = value === 'options' ? ''
        : (value === 'runtime' ? runtime : value === 'profile' ? (canProfile ? profile : '') : model) || copy.choose;
      return <li key={value}>
        <button type="button" title={typeof summary === 'string' && summary ? summary : undefined} aria-current={step === value ? 'step' : undefined}
          disabled={disabled || value === 'profile' && !canProfile || value === 'model' && !canModel || value === 'options' && !canOptions}
          onClick={() => onSelect(value)}>
          <span className="model-settings-step-number" aria-hidden="true">{index < steps.indexOf(step) ? <Icon name="check" size={16} /> : index + 1}</span>
          <span aria-hidden="true">{copy[`${value}Step`]}</span>
          <span className="sr-only"><strong>{copy[value]}</strong> {summary && <small>{summary}</small>}</span>
        </button>
      </li>;
    })}</ol>
  </nav>;
}
