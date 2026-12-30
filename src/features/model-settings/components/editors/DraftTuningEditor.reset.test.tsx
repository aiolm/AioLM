import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/shared/i18n/i18n';
import { SERVER_OPTIONS } from '@/shared/config/server-options/serverOptions';
import { testConfig } from '@/testing/appStore';
import type { AppConfig } from '@/shared/api/types';
import DraftTuningEditor from './DraftTuningEditor';
import { withManualOverrides } from '@/shared/config/tuning/tuningDefaults';

const runtime = {
  options: SERVER_OPTIONS,
  verified: false,
  loading: false,
  error: undefined,
  capabilities: undefined,
  refresh: vi.fn(),
};

function mount(section: string, initialConfig: AppConfig, benchmark = false) {
  const onInvalid = vi.fn();
  function Harness() {
    const [cfg, setCfg] = useState(initialConfig);
    return <>
      <DraftTuningEditor
        cfg={cfg}
        section={section}
        disabled={false}
        benchmark={benchmark}
        runtime={runtime}
        onChange={patch => setCfg(current => ({ ...current, ...withManualOverrides(current, patch) }))}
        onInvalid={onInvalid}
      />
      <output data-testid="draft-config">{JSON.stringify(cfg)}</output>
    </>;
  }
  render(<I18nProvider initialLocale="en"><Harness /></I18nProvider>);
  return { onInvalid, config: () => JSON.parse(screen.getByTestId('draft-config').textContent ?? '{}') as AppConfig };
}

describe('fixed numeric settings', () => {
  it('accepts model context zero or at least 512 without accepting a value native save would clamp', () => {
    const { config, onInvalid } = mount('tuning', { ...testConfig, ctx_size: 0, runtime_defaults: [] });
    const context = screen.getByRole('spinbutton', { name: /^--ctx-size\b/ });
    fireEvent.change(context, { target: { value: '256' } });
    expect(context).toHaveAttribute('aria-invalid', 'true');
    expect(onInvalid).toHaveBeenLastCalledWith('ctx_size', true);
    expect(config().ctx_size).toBe(0);
    fireEvent.change(context, { target: { value: '512' } });
    expect(config().ctx_size).toBe(512);
    fireEvent.change(context, { target: { value: '0' } });
    expect(config().ctx_size).toBe(0);
  });

  it('rejects explicit microbatches above batch and batch reductions below explicit microbatch', () => {
    const { config, onInvalid } = mount('tuning', { ...testConfig, batch_size: 2048, ubatch_size: 512, runtime_defaults: [] });
    const batch = screen.getByRole('spinbutton', { name: /^--batch-size\b/ });
    const microbatch = screen.getByRole('spinbutton', { name: /^--ubatch-size\b/ });
    fireEvent.change(microbatch, { target: { value: '4096' } });
    expect(onInvalid).toHaveBeenLastCalledWith('ubatch_size', true);
    expect(config().ubatch_size).toBe(512);
    fireEvent.change(batch, { target: { value: '256' } });
    expect(onInvalid).toHaveBeenLastCalledWith('batch_size', true);
    expect(config().batch_size).toBe(2048);
    fireEvent.change(microbatch, { target: { value: '128' } });
    expect(onInvalid).toHaveBeenCalledWith('batch_size', false);
    expect(config()).toMatchObject({ batch_size: 256, ubatch_size: 128 });
  });

  it('validates manual microbatch against the effective inherited batch, not its stale raw placeholder', () => {
    const { config, onInvalid } = mount('tuning', { ...testConfig, batch_size: 128, ubatch_size: 512, runtime_defaults: ['batch_size'] });
    expect(screen.getByRole('spinbutton', { name: /^--batch-size\b/ })).toHaveValue(2048);
    fireEvent.change(screen.getByRole('spinbutton', { name: /^--ubatch-size\b/ }), { target: { value: '1024' } });
    expect(onInvalid).toHaveBeenLastCalledWith('ubatch_size', false);
    expect(config()).toMatchObject({ batch_size: 128, ubatch_size: 1024, runtime_defaults: ['batch_size'] });
  });

  it('allows a smaller manual batch without rewriting or blocking an inherited microbatch', () => {
    const { config, onInvalid } = mount('tuning', { ...testConfig, batch_size: 2048, ubatch_size: 512, runtime_defaults: ['ubatch_size'] });
    fireEvent.change(screen.getByRole('spinbutton', { name: /^--batch-size\b/ }), { target: { value: '128' } });
    expect(onInvalid).toHaveBeenLastCalledWith('batch_size', false);
    expect(config()).toMatchObject({ batch_size: 128, ubatch_size: 512, runtime_defaults: ['ubatch_size'] });
    expect(screen.getByRole('spinbutton', { name: /^--ubatch-size\b/ })).not.toHaveAttribute('aria-invalid');
  });

  it('moves size sliders between their stops and stores the setting value, not the position', () => {
    const { config, onInvalid } = mount('tuning', { ...testConfig, ctx_size: 40000, batch_size: 2048, ubatch_size: 512, runtime_defaults: [] });
    const context = screen.getByRole('slider', { name: /^--ctx-size\b/ });
    expect(context).toHaveAttribute('aria-valuetext', '40000');
    fireEvent.pointerUp(context);
    fireEvent.blur(context);
    expect(config().ctx_size).toBe(40000);
    fireEvent.change(context, { target: { value: '0' } });
    fireEvent.pointerUp(context);
    expect(config().ctx_size).toBe(0);
    expect(context).toHaveAttribute('aria-valuetext', '0');

    const microbatch = screen.getByRole('slider', { name: /^--ubatch-size\b/ });
    fireEvent.change(microbatch, { target: { value: microbatch.getAttribute('max') } });
    fireEvent.pointerUp(microbatch);
    expect(config()).toMatchObject({ batch_size: 2048, ubatch_size: 2048 });
    expect(onInvalid).toHaveBeenLastCalledWith('ubatch_size', false);
  });

  it('offers no slider for identifiers and steps decimals by their own increment', () => {
    mount('sampling', { ...testConfig, top_p: 0.95, runtime_defaults: [] });
    fireEvent.click(screen.getByText('More llama.cpp sampling controls'));
    expect(screen.getByRole('spinbutton', { name: /^--seed\b/ })).toBeInTheDocument();
    expect(screen.queryByRole('slider', { name: /^--seed\b/ })).not.toBeInTheDocument();
    const topP = screen.getByRole<HTMLInputElement>('spinbutton', { name: /^--top-p\b/ });
    topP.stepUp();
    expect(topP.value).toBe('0.96');
  });

  it('accepts the keep-all sentinel without changing the default keep policy', () => {
    const { config, onInvalid } = mount('tuning', { ...testConfig, keep: 0, runtime_defaults: [] });
    const keep = screen.getByRole('spinbutton', { name: /^--keep\b/ });
    expect(keep).toHaveValue(0);
    fireEvent.change(keep, { target: { value: '-1' } });
    fireEvent.blur(keep);
    expect(config().keep).toBe(-1);
    expect(onInvalid).toHaveBeenLastCalledWith('keep', false);
  });

  it('accepts disabled Top-k and temperatures above one', () => {
    const { config, onInvalid } = mount('sampling', { ...testConfig, runtime_defaults: [] });
    const topK = screen.getByRole('spinbutton', { name: /^--top-k\b/ });
    const temperature = screen.getByRole('spinbutton', { name: /^--temp\b/ });
    fireEvent.change(topK, { target: { value: '0' } });
    fireEvent.change(temperature, { target: { value: '1.5' } });
    expect(config()).toMatchObject({ top_k: 0, temperature: 1.5 });
    expect(onInvalid).toHaveBeenLastCalledWith('temperature', false);
  });

  it('shows stored advanced values outside slider policy without rewriting them on blur', () => {
    const { config } = mount('sampling', { ...testConfig, runtime_defaults: [], chat_options: { dry_multiplier: 4, mirostat: 3 } });
    fireEvent.click(screen.getByText('More llama.cpp sampling controls'));
    const multiplier = screen.getByRole('spinbutton', { name: /^--dry-multiplier\b/ });
    expect(multiplier).toHaveValue(4);
    expect(screen.getByRole('textbox', { name: 'Custom value for Mirostat mode' })).toHaveValue('3');
    fireEvent.blur(multiplier);
    expect(config().chat_options).toEqual({ dry_multiplier: 4, mirostat: 3 });
  });

  it('rejects zero repetition penalty but accepts a positive value below slider step', () => {
    const { config, onInvalid } = mount('sampling', { ...testConfig, runtime_defaults: [], chat_options: { repeat_penalty: 1 } });
    fireEvent.click(screen.getByText('More llama.cpp sampling controls'));
    const penalty = screen.getByRole('spinbutton', { name: /^--repeat-penalty\b/ });
    fireEvent.change(penalty, { target: { value: '0' } });
    expect(penalty).toHaveAttribute('aria-invalid', 'true');
    expect(onInvalid).toHaveBeenLastCalledWith('repeat_penalty', true);
    expect(config().chat_options.repeat_penalty).toBe(1);
    fireEvent.change(penalty, { target: { value: '0.001' } });
    expect(onInvalid).toHaveBeenLastCalledWith('repeat_penalty', false);
    expect(config().chat_options.repeat_penalty).toBe(0.001);
    expect(penalty).toBeValid();
  });

  it('accepts disabled or positive idle sleep but rejects zero without replacing the stored value', () => {
    const { config, onInvalid } = mount('tuning', { ...testConfig, sleep_idle_seconds: -1, runtime_defaults: [] });
    const sleep = screen.getByRole('spinbutton', { name: /^--sleep-idle-seconds\b/ });
    fireEvent.change(sleep, { target: { value: '0' } });
    expect(sleep).toHaveAttribute('aria-invalid', 'true');
    expect(onInvalid).toHaveBeenLastCalledWith('sleep_idle_seconds', true);
    expect(config().sleep_idle_seconds).toBe(-1);
    fireEvent.change(sleep, { target: { value: '1' } });
    expect(config().sleep_idle_seconds).toBe(1);
    fireEvent.change(sleep, { target: { value: '-1' } });
    expect(config().sleep_idle_seconds).toBe(-1);
  });

  it('displays effective request aliases and replaces them only on explicit edits', () => {
    const { config } = mount('sampling', { ...testConfig, runtime_defaults: [], chat_options: { mirostat_eta: 0.7, mirostat_lr: 0.2, mirostat_tau: 9, max_completion_tokens: 512 } });
    fireEvent.click(screen.getByText('More llama.cpp sampling controls'));
    const rate = screen.getByRole('spinbutton', { name: /^--mirostat-lr\b/ });
    expect(rate).toHaveValue(0.7);
    expect(screen.getByRole('spinbutton', { name: /^--mirostat-ent\b/ })).toHaveValue(9);
    const tokens = screen.getByRole('spinbutton', { name: /^--predict\b/ });
    expect(tokens).toHaveValue(512);
    expect(config().chat_options).toEqual({ mirostat_eta: 0.7, mirostat_lr: 0.2, mirostat_tau: 9, max_completion_tokens: 512 });
    fireEvent.change(rate, { target: { value: '0.3' } });
    fireEvent.blur(rate);
    expect(config().chat_options).toEqual({ mirostat_lr: 0.3, mirostat_tau: 9, max_completion_tokens: 512 });
    fireEvent.change(tokens, { target: { value: '256' } });
    fireEvent.blur(tokens);
    expect(config().chat_options).toEqual({ mirostat_lr: 0.3, mirostat_tau: 9, max_tokens: 256 });
  });

  it('retains saved negative windows visibly but rejects new negative request values', () => {
    const { config, onInvalid } = mount('sampling', { ...testConfig, runtime_defaults: [], chat_options: { repeat_last_n: -1, dry_penalty_last_n: -1 } });
    fireEvent.click(screen.getByText('More llama.cpp sampling controls'));
    const repeat = screen.getByRole('spinbutton', { name: /^--repeat-last-n\b/ });
    const dry = screen.getByRole('spinbutton', { name: /^--dry-penalty-last-n\b/ });
    expect(repeat).toHaveValue(-1);
    expect(dry).toHaveValue(-1);
    fireEvent.blur(repeat);
    expect(config().chat_options).toEqual({ repeat_last_n: -1, dry_penalty_last_n: -1 });
    fireEvent.change(repeat, { target: { value: '-2' } });
    expect(onInvalid).toHaveBeenLastCalledWith('repeat_last_n', true);
    expect(config().chat_options.repeat_last_n).toBe(-1);
    fireEvent.change(repeat, { target: { value: '0' } });
    expect(config().chat_options.repeat_last_n).toBe(0);
  });

  it('edits request-only settings under their real JSON key without inventing a CLI flag', () => {
    const { config } = mount('sampling', { ...testConfig, runtime_defaults: [], chat_options: { id_slot: 2 } });
    fireEvent.click(screen.getByText('More llama.cpp sampling controls'));
    const slot = screen.getByRole('spinbutton', { name: /^id_slot\b/ });
    expect(slot).toHaveValue(2);
    fireEvent.change(slot, { target: { value: '3' } });
    fireEvent.blur(slot);
    expect(config().chat_options).toEqual({ id_slot: 3 });
  });
});

describe('draft tuning field resets', () => {
  it('keeps native context, server parallelism and cache settings editable in benchmark mode', () => {
    const { config } = mount('tuning', { ...testConfig, ctx_size: 8192, parallel: 2, cache_type_k: 'q8_0', runtime_defaults: [] }, true);
    const context = screen.getByRole('spinbutton', { name: /^--ctx-size\b/ });
    const parallel = screen.getByRole('spinbutton', { name: /^--parallel\b/ });
    expect(context).toBeEnabled();
    expect(parallel).toBeEnabled();
    fireEvent.change(context, { target: { value: '32768' } });
    fireEvent.change(parallel, { target: { value: '4' } });
    expect(config()).toMatchObject({ ctx_size: 32768, parallel: 4, cache_type_k: 'q8_0' });
  });

  it('preserves native request values in benchmark mode until explicitly cleared', () => {
    const { config } = mount('sampling', { ...testConfig, temperature: 0.7, runtime_defaults: [] }, true);
    expect(screen.getByRole('spinbutton', { name: /^--temp\b/ })).toBeDisabled();
    const clear = screen.getByRole('button', { name: 'Reset Temperature to default' });
    expect(clear).toBeEnabled();
    expect(config().temperature).toBe(0.7);
    fireEvent.click(clear);
    expect(config().runtime_defaults).toContain('temperature');
  });

  it('clears a custom Mirostat draft and preserves the controlled reset patch', () => {
    const { config, onInvalid } = mount('sampling', { ...testConfig, runtime_defaults: [], chat_options: { mirostat: 1, min_p: 0.2 } });
    fireEvent.click(screen.getByText('More llama.cpp sampling controls'));
    const minP = screen.getByRole('spinbutton', { name: /^--min-p\b/ });
    fireEvent.change(minP, { target: { value: '1.5' } });
    fireEvent.blur(minP);
    expect(onInvalid).toHaveBeenCalledWith('min_p', true);

    const mirostat = screen.getByRole('combobox', { name: /^--mirostat\b/ });
    fireEvent.click(mirostat);
    fireEvent.click(screen.getByRole('option', { name: 'Custom numeric value' }));
    const custom = screen.getByRole('textbox', { name: 'Custom value for Mirostat mode' });
    fireEvent.change(custom, { target: { value: 'not-a-number' } });
    fireEvent.blur(custom);
    expect(onInvalid).toHaveBeenCalledWith('mirostat', true);
    expect(screen.getByRole('button', { name: 'Reset Mirostat mode to default' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Reset Mirostat mode to default' }));

    expect(screen.queryByRole('textbox', { name: 'Custom value for Mirostat mode' })).not.toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: /^--mirostat\b/ })).toHaveTextContent('Disabled');
    expect(screen.getByRole('spinbutton', { name: /^--min-p\b/ })).toHaveValue(1.5);
    expect(config().runtime_defaults).not.toContain('mirostat');
    expect(config().chat_options).toMatchObject({ min_p: 0.2 });
    expect(config().chat_options).not.toHaveProperty('mirostat');
    expect(onInvalid).toHaveBeenLastCalledWith('mirostat', false);
  });

  it.each([
    ['spec_type', /^--spec-type\b/, 'Speculative type(s)', 'Custom / comma-separated', 'Custom value for Speculative type(s)', 'future-draft', testConfig],
    ['spec_draft_ngl', /^--spec-draft-ngl\b/, 'Draft GPU layers', 'Custom numeric value', 'Custom value for Draft GPU layers', '37', { ...testConfig, spec_type: 'draft-simple' }],
  ])('clears the %s custom input through the real caller reset path', (key, identifier, label, customOption, inputName, value, baseCfg) => {
    const { config } = mount('adapters', { ...baseCfg, runtime_defaults: [] });
    const select = screen.getByRole('combobox', { name: identifier });
    fireEvent.click(select);
    fireEvent.click(screen.getByRole('option', { name: customOption }));
    const custom = screen.getByRole('textbox', { name: inputName });
    fireEvent.change(custom, { target: { value } });
    fireEvent.blur(custom);
    fireEvent.click(screen.getByRole('button', { name: `Reset ${label} to default` }));

    expect(screen.queryByRole('textbox', { name: inputName })).not.toBeInTheDocument();
    expect(config().runtime_defaults).toContain(key);
    if (key === 'spec_type') {
      expect(document.querySelector('[data-default-field="spec_draft_ngl"]')).toHaveAttribute('hidden');
    }
  });

  it('clears stale invalid drafts on external config replacement and revalidates paired batch sizes on reset', () => {
    const onInvalid = vi.fn();
    const onChange = vi.fn();
    const initial = { ...testConfig, batch_size: 2048, ubatch_size: 512, ctx_size: 4096, runtime_defaults: [] };
    const view = render(
      <I18nProvider initialLocale="en">
        <DraftTuningEditor cfg={initial} section="tuning" disabled={false} runtime={runtime} onChange={onChange} onInvalid={onInvalid} />
      </I18nProvider>,
    );
    fireEvent.change(screen.getByRole('spinbutton', { name: /^--ctx-size\b/ }), { target: { value: '256' } });
    expect(onInvalid).toHaveBeenLastCalledWith('ctx_size', true);

    view.rerender(
      <I18nProvider initialLocale="en">
        <DraftTuningEditor cfg={{ ...initial, ctx_size: 8192 }} section="tuning" disabled={false} runtime={runtime} onChange={onChange} onInvalid={onInvalid} />
      </I18nProvider>,
    );
    expect(onInvalid).toHaveBeenLastCalledWith('ctx_size', false);
    expect(screen.getByRole('spinbutton', { name: /^--ctx-size\b/ })).toHaveValue(8192);
    view.unmount();

    const paired = mount('tuning', { ...testConfig, batch_size: 2048, ubatch_size: 2048, runtime_defaults: [] });
    fireEvent.change(screen.getByRole('spinbutton', { name: /^--batch-size\b/ }), { target: { value: '512' } });
    expect(paired.onInvalid).toHaveBeenLastCalledWith('batch_size', true);
    fireEvent.click(screen.getByRole('button', { name: 'Reset Micro batch size to default' }));
    expect(paired.onInvalid).toHaveBeenCalledWith('batch_size', false);
  });

  it('defers custom Mirostat commits until typed and links invalid input to an alert error message', () => {
    const onInvalid = vi.fn();
    const onChange = vi.fn();
    render(
      <I18nProvider initialLocale="en">
        <DraftTuningEditor
          cfg={{ ...testConfig, runtime_defaults: [], chat_options: { mirostat: 1 } }}
          section="sampling"
          disabled={false}
          runtime={runtime}
          onChange={onChange}
          onInvalid={onInvalid}
        />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByText('More llama.cpp sampling controls'));
    fireEvent.click(screen.getByRole('combobox', { name: /^--mirostat\b/ }));
    fireEvent.click(screen.getByRole('option', { name: 'Custom numeric value' }));
    expect(onChange).not.toHaveBeenCalled();
    const custom = screen.getByRole('textbox', { name: 'Custom value for Mirostat mode' });
    fireEvent.change(custom, { target: { value: 'not-a-number' } });
    expect(custom).toHaveAttribute('aria-invalid', 'true');
    const error = screen.getByRole('alert');
    expect(custom.getAttribute('aria-describedby')?.split(' ')).toContain(error.id);
  });
});
