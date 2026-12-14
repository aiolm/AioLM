import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '@/shared/api/types';
import { parseRuntimeHelp } from '@/shared/config/server-options/serverOptions';
import { withManualOverrides } from '@/shared/config/tuning/tuningDefaults';
import { I18nProvider } from '@/shared/i18n/i18n';
import { testConfig } from '@/testing/appStore';
import { OptionFilterContext } from '@/features/tuning/components/OptionFilterContext';
import DraftTuningEditor from './DraftTuningEditor';

const verifiedRuntime = {
  options: parseRuntimeHelp([
    '--spec-type TYPE      speculative mode (default: none)',
    '--spec-draft-ngl N    draft layers (default: auto)',
    '--spec-draft-n-max N  max draft (default: 3)',
    '--mirostat N          use Mirostat sampling (default: 0)',
    '--mirostat-lr N       Mirostat learning rate (default: 0.1)',
    '--dry-multiplier N    DRY multiplier (default: 0.0)',
    '--dry-base N          DRY base (default: 1.75)',
  ].join('\n')),
  verified: true,
  loading: false,
  error: undefined,
  capabilities: undefined,
  refresh: vi.fn(),
};

function mountEditor(initialConfig: AppConfig, section: string, query = '') {
  const onInvalid = vi.fn();
  const patches: Partial<AppConfig>[] = [];
  function Harness() {
    const [cfg, setCfg] = useState(initialConfig);
    return (
      <OptionFilterContext.Provider value={query}>
        <DraftTuningEditor
          cfg={cfg}
          section={section}
          disabled={false}
          runtime={verifiedRuntime}
          onChange={patch => {
            patches.push(patch);
            setCfg(current => ({ ...current, ...withManualOverrides(current, patch) }));
          }}
          onInvalid={onInvalid}
        />
        <output data-testid="draft-json">{JSON.stringify(cfg)}</output>
      </OptionFilterContext.Provider>
    );
  }
  const view = render(<I18nProvider initialLocale="en"><Harness /></I18nProvider>);
  return {
    view,
    onInvalid,
    patches,
    config: () => JSON.parse(screen.getByTestId('draft-json').textContent ?? '{}') as AppConfig,
  };
}

describe('DraftTuningEditor conditional option relevance', () => {
  it('hides default draft params on none/ngram-mod while keeping emitted overrides and search matches visible', () => {
    const { view } = mountEditor({ ...testConfig, runtime_defaults: [], spec_type: 'none', spec_draft_n_max: 3, spec_draft_ngl: 'auto' }, 'adapters');
    expect(document.querySelector('[data-default-field="spec_draft_n_max"]')).toHaveAttribute('hidden');
    expect(document.querySelector('[data-default-field="spec_draft_ngl"]')).toHaveAttribute('hidden');

    view.rerender(
      <I18nProvider initialLocale="en">
        <OptionFilterContext.Provider value="--spec-draft-n-max">
          <DraftTuningEditor
            cfg={{ ...testConfig, runtime_defaults: [], spec_type: 'none', spec_draft_n_max: 3, spec_draft_ngl: 'auto' }}
            section="adapters"
            disabled={false}
            runtime={verifiedRuntime}
            onChange={vi.fn()}
            onInvalid={vi.fn()}
          />
        </OptionFilterContext.Provider>
      </I18nProvider>,
    );
    const matchedField = document.querySelector('[data-default-field="spec_draft_n_max"]');
    expect(matchedField).not.toHaveAttribute('hidden');
    expect(screen.getByRole('spinbutton', { name: /^--spec-draft-n-max\b/ })).toBeEnabled();
    expect(document.querySelector('[data-inactive-note="spec_draft_n_max"]')).toBeVisible();
  });

  it('keeps ngram-mod n_max visible and reveals saved spec_draft_ngl override', () => {
    mountEditor({ ...testConfig, runtime_defaults: [], spec_type: 'ngram-mod', spec_draft_n_max: 3, spec_draft_ngl: '37' }, 'adapters');
    expect(document.querySelector('[data-default-field="spec_draft_n_max"]')).not.toHaveAttribute('hidden');
    expect(document.querySelector('[data-default-field="spec_draft_ngl"]')).not.toHaveAttribute('hidden');
    expect(document.querySelector('[data-inactive-note="spec_draft_ngl"]')).toBeVisible();
  });

  it('keeps an invalid child draft visible when the parent turns off until reset', () => {
    const { onInvalid } = mountEditor({ ...testConfig, chat_options: { mirostat: 2, mirostat_lr: 0.2 } }, 'sampling');
    fireEvent.click(screen.getByText('More llama.cpp sampling controls'));
    const lr = screen.getByRole('slider', { name: /^--mirostat-lr\b/ }).parentElement!.querySelector<HTMLInputElement>('input[type="number"]')!;
    fireEvent.change(lr, { target: { value: '9' } });
    expect(onInvalid).toHaveBeenCalledWith('mirostat_lr', true);

    fireEvent.click(screen.getByRole('combobox', { name: /^--mirostat\b/ }));
    fireEvent.click(screen.getByRole('option', { name: 'Disabled' }));

    expect(document.querySelector('[data-default-field="mirostat_lr"]')).not.toHaveAttribute('hidden');
    fireEvent.click(screen.getByRole('button', { name: 'Reset Mirostat learning rate to default' }));
    expect(onInvalid).toHaveBeenLastCalledWith('mirostat_lr', false);
    expect(document.querySelector('[data-default-field="mirostat_lr"]')).toHaveAttribute('hidden');
  });

  it('freezes decimal parent visibility while typing "0." and preserves saved child values on off->on round-trip', () => {
    const { config, patches } = mountEditor({ ...testConfig, chat_options: { dry_multiplier: 0.8, dry_base: 2.1 } }, 'sampling');
    fireEvent.click(screen.getByText('More llama.cpp sampling controls'));
    const dryNum = screen.getByRole('slider', { name: /^--dry-multiplier\b/ }).parentElement!.querySelector<HTMLInputElement>('input[type="number"]')!;
    fireEvent.focus(dryNum);
    fireEvent.change(dryNum, { target: { value: '0.' } });
    expect(document.querySelector('[data-default-field="dry_allowed_length"]')).not.toHaveAttribute('hidden');
    expect(document.querySelector('[data-default-field="dry_base"]')).not.toHaveAttribute('hidden');

    fireEvent.change(dryNum, { target: { value: '0' } });
    fireEvent.blur(dryNum);
    expect(document.querySelector('[data-default-field="dry_allowed_length"]')).toHaveAttribute('hidden');
    // Saved override dry_base: 2.1 must stay visible with inactive note and remain preserved.
    expect(document.querySelector('[data-default-field="dry_base"]')).not.toHaveAttribute('hidden');
    expect(document.querySelector('[data-inactive-note="dry_base"]')).toBeVisible();
    expect(config().chat_options.dry_base).toBe(2.1);

    fireEvent.change(dryNum, { target: { value: '0.8' } });
    expect(config().chat_options.dry_base).toBe(2.1);
    expect(patches.every(patch => !patch.chat_options || !('dry_base' in patch.chat_options) || patch.chat_options.dry_base === 2.1)).toBe(true);
  });

  it('keeps the speculative subgroup visible when searching for a slotted draft model', () => {
    render(
      <I18nProvider initialLocale="en">
        <OptionFilterContext.Provider value="--spec-draft-model">
          <DraftTuningEditor
            cfg={{ ...testConfig, runtime_defaults: [], spec_type: 'none' }}
            section="adapters"
            disabled={false}
            runtime={verifiedRuntime}
            draftModelSlot={<div data-testid="slotted-draft-model">Draft model control</div>}
            onChange={vi.fn()}
            onInvalid={vi.fn()}
          />
        </OptionFilterContext.Provider>
      </I18nProvider>,
    );
    const subgroup = document.querySelector('.tuning-subgroup');
    expect(subgroup).not.toHaveAttribute('hidden');
    expect(screen.getByTestId('slotted-draft-model')).toBeVisible();
  });
});
