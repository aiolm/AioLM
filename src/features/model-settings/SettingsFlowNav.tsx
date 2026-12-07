import type { ReactNode } from 'react';
import { useI18n } from '../../shared/i18n/i18n';
import { settingsFlowCopy } from '../../shared/i18n/settingsFlowCopy';

export type SettingsStep = 'runtime' | 'profile' | 'model' | 'options';

export default function SettingsFlowNav({ step, runtime, profile, model, canProfile, canModel, canOptions, disabled, onSelect }: {
  step: SettingsStep; runtime: ReactNode; profile: string; model: ReactNode; canProfile: boolean; canModel: boolean; canOptions: boolean;
  disabled: boolean; onSelect: (step: SettingsStep) => void;
}) {
  const { locale } = useI18n(); const copy = settingsFlowCopy[locale];
  return <nav className="model-settings-flow" aria-label={copy.journey}>
    <ol>{(['runtime', 'profile', 'model', 'options'] as const).map((value, index) => {
      const summary = value === 'options' ? ''
        : (value === 'runtime' ? runtime : value === 'profile' ? (canProfile ? profile : '') : (canModel ? model : '')) || copy.choose;
      return <li key={value}>
        <button type="button" aria-current={step === value ? 'step' : undefined}
          disabled={disabled || value === 'profile' && !canProfile || value === 'model' && !canModel || value === 'options' && !canOptions}
          onClick={() => onSelect(value)}>
          <span className="model-settings-step-number" aria-hidden="true">{index + 1}</span>
          <span><strong>{copy[value]}</strong>{summary && <small title={typeof summary === 'string' ? summary : undefined}>{summary}</small>}</span>
        </button>
      </li>;
    })}</ol>
  </nav>;
}
