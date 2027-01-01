import { cfg, mount, numeric, openOptions } from '@/testing/modelSettingsDialog';
import { defined } from '@/testing/assertDefined';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { I18nProvider } from '@/shared/i18n/i18n';
import { ModelSettingsDialog, type ModelSettingsDialogProps } from './ModelSettingsDialog';
import { rememberExecution } from '@/shared/state/modelExecutionState';
import { DEFAULT_PROFILE_KEYS, captureProfile, defaultSettingsProfile, emptyProfileLibrary, materializeProfileApplication, profileTargetKey, type SettingsProfile } from '@/shared/config/profiles/settingsProfiles';
import { RUNTIME_DEFAULT_KEYS } from '@/shared/config/tuning/tuningDefaults';
import * as api from '@/shared/api';
import { appliedProfile, mergeProfileEditor } from '@/shared/config/profiles/profileEditor';

const match: { objectContaining: (value: Record<string, unknown>) => unknown } = expect;

// Each file keeps isolated mocks and the original semantic journeys.
describe('model settings editor', { timeout: 45000 }, () => {
  beforeEach(() => { localStorage.clear(); vi.restoreAllMocks(); });

  it('refreshes resource estimates as execution settings change before applying them', async () => {
    const { onApply, onProfileCommit } = mount({ initialSection: 'tuning' });
    await waitFor(() => expect(screen.getByTestId('resource-ram')).toHaveTextContent('2.00 GiB'));
    expect(screen.getByTestId('resource-disk')).toHaveTextContent('0 B');
    numeric('ctx_size').focus();
    fireEvent.change(numeric('ctx_size'), { target: { value: '8192' } });
    await waitFor(() => expect(api.estimateModelResources).toHaveBeenLastCalledWith(expect.objectContaining({ ctx_size: 8192 }), expect.any(Array)));
    // Refreshed estimates must not take focus or input away from the edited control.
    await waitFor(() => expect(screen.getByTestId('resource-ram')).toHaveTextContent('2.00 GiB'));
    expect(numeric('ctx_size')).toHaveFocus();
    expect(numeric('ctx_size')).toHaveValue(8192);
    fireEvent.change(numeric('ngl'), { target: { value: '25' } });
    await waitFor(() => expect(api.estimateModelResources).toHaveBeenLastCalledWith(expect.objectContaining({ ngl: 25, ctx_size: 8192 }), expect.any(Array)));
    expect(onApply).not.toHaveBeenCalled();
    expect(onProfileCommit).not.toHaveBeenCalled();
  });

  it('focuses its heading after opening unless focus already moved to a control', async () => {
    const nextFrame = () => act(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    mount({ initialSection: 'tuning' });
    await nextFrame();
    expect(screen.getByRole('heading', { name: 'Model & settings' })).toHaveFocus();
    cleanup();
    mount({ initialSection: 'tuning' });
    // A control focused before the opening frame keeps its focus.
    numeric('ctx_size').focus();
    await nextFrame();
    expect(numeric('ctx_size')).toHaveFocus();
  });

  it.each(['default', 'session', 'benchmark'] as const)('saves edited options into the named selected profile from the %s target', async mode => {
    const source = captureProfile(cfg, 'Selected profile', 'global', 'Saved prompt');
    const application = materializeProfileApplication(cfg, 'Saved prompt', source);
    const { onApply, onProfileCommit, onClose, getSaved } = mount({ mode, initialSection: 'tuning', initialConfig: { ...cfg,
      settings_profiles: { ...emptyProfileLibrary(), entries: [source], applied: { [profileTargetKey(cfg.active_model)]: application } } } });
    fireEvent.change(numeric('ngl'), { target: { value: '25' } });
    const save = screen.getByRole('button', { name: 'Save profile' });
    expect(save).toHaveAccessibleDescription('Save to: Selected profile');
    fireEvent.click(save);
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(onProfileCommit).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Selected profile' })).toBeVisible());
    const [next, edit, applyTarget] = defined(vi.mocked(onProfileCommit).mock.calls[0]);
    expect(applyTarget).toBe(true);
    expect(next.ngl).toBe(25);
    expect(edit.application.profile_id).toBe(source.id);
    expect(edit.library.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')).toHaveLength(1);
    expect(edit.library.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')[0]).toMatchObject({ id: source.id, name: source.name, settings: { ngl: 25 } });
    expect(getSaved().settings_profiles?.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')[0]).toMatchObject({ id: source.id, settings: { ngl: 25 } });
    expect(screen.getByRole('dialog', { name: mode === 'session' ? 'Load model' : 'Model & settings' })).toBeVisible();
    expect(onApply).not.toHaveBeenCalled(); expect(onClose).not.toHaveBeenCalled();
  });

  it.each([
    ['en', 'Save profile', 'Save to: Selected profile'], ['ko', '프로필 저장', '저장 대상: Selected profile'],
    ['ja', 'プロファイルを保存', '保存先: Selected profile'], ['zh', '保存预设', '保存到: Selected profile'],
  ] as const)('names the existing profile save target in %s', (locale, label, description) => {
    const source = captureProfile(cfg, 'Selected profile', 'model', '');
    const application = materializeProfileApplication(cfg, '', source);
    mount({ initialConfig: { ...cfg, settings_profiles: { ...emptyProfileLibrary(), entries: [source],
      applied: { [profileTargetKey(cfg.active_model)]: application } } } }, locale);
    expect(screen.getByRole('button', { name: label })).toHaveAccessibleDescription(description);
  });

  it('keeps the editor open across repeated saves to the same profile and closes without discarding saved values', async () => {
    const source = captureProfile(cfg, 'Editable profile', 'global', 'Saved prompt');
    const application = materializeProfileApplication(cfg, 'Saved prompt', source);
    const { onApply, onProfileCommit, onClose, getSaved } = mount({ initialSection: 'tuning', initialConfig: { ...cfg,
      settings_profiles: { ...emptyProfileLibrary(), entries: [source], applied: { [profileTargetKey(cfg.active_model)]: application } } } });
    fireEvent.change(numeric('ctx_size'), { target: { value: '8192' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Editable profile' })).toBeVisible());
    expect(getSaved().settings_profiles?.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')).toEqual([match.objectContaining({ id: source.id, revision: source.revision + 1, settings: match.objectContaining({ ctx_size: 8192 }) })]);
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    expect(numeric('ctx_size')).toHaveValue(8192);

    fireEvent.change(numeric('ctx_size'), { target: { value: '12288' } });
    expect(screen.getByRole('heading', { name: 'Editable profile · Editing' })).toBeVisible();
    fireEvent.change(numeric('ctx_size'), { target: { value: '8192' } });
    expect(screen.getByRole('heading', { name: 'Editable profile' })).toBeVisible();
    fireEvent.change(screen.getByRole('textbox', { name: 'Default system prompt' }), { target: { value: 'Updated prompt' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Editable profile' })).toBeVisible());
    expect(onProfileCommit).toHaveBeenCalledTimes(2);
    expect(getSaved().settings_profiles?.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')).toEqual([match.objectContaining({ id: source.id, revision: source.revision + 2, system_prompt: 'Updated prompt', settings: match.objectContaining({ ctx_size: 8192 }) })]);
    expect(appliedProfile(getSaved())).toMatchObject({ profile_id: source.id, profile_revision: source.revision + 2, system_prompt: 'Updated prompt' });
    expect(onApply).not.toHaveBeenCalled(); expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.queryByText('Discard unsaved changes?')).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Model & settings' })).not.toBeInTheDocument();
  });

  it('offers reset and save in the profile selection detail and keeps them in option editing', () => {
    mount({ initialSection: 'profiles' });
    const current = within(screen.getByRole('region', { name: 'Current values' }));
    expect(current.getByRole('button', { name: 'Save profile' })).toBeVisible();
    expect(current.getByRole('button', { name: 'Reset options to defaults' })).toBeVisible();
    openOptions();
    const banner = screen.getByRole('button', { name: 'Save profile' }).closest('.settings-profile-banner')!;
    expect(within(banner as HTMLElement).getAllByRole('button').map(button => button.textContent)).toEqual([
      'Reset options to defaults', 'Save profile', 'Save as new',
    ]);
  });

  it('shows only the designated default before a model is selected and protects it', () => {
    mount({ initialConfig: { ...cfg, active_model: '' }, initialSection: 'profiles' });
    expect(document.querySelectorAll('.settings-profile-chip')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Default · Selected · Default profile' }));
    const current = within(screen.getByRole('region', { name: 'Current values' }));
    expect(current.getByRole('button', { name: 'Delete profile' })).toBeDisabled();
    expect(current.queryByRole('button', { name: 'Select this profile' })).not.toBeInTheDocument();
    expect(current.getByRole('button', { name: 'Save profile' })).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Preset profiles' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Close' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
  });

  it('keeps launch cancellation separate from closing the editor', () => {
    const onCancelStart = vi.fn();
    const { onClose } = mount({ busy: true, startPending: true, liveState: 'starting', onCancelStart });
    expect(screen.getByRole('button', { name: 'Close' })).toBeEnabled();
    expect(screen.getAllByRole('button', { name: 'Cancel' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancelStart).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each(['close button', 'Escape'])('dismisses a pending start with %s without cancelling it', method => {
    const onCancelStart = vi.fn();
    const { onClose } = mount({ busy: true, startPending: true, liveState: 'stopped', preflightState: 'checking', onCancelStart });
    const dialog = screen.getByRole('dialog', { name: 'Model & settings' });
    if (method === 'close button') fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    else fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(onCancelStart).not.toHaveBeenCalled();
    expect(dialog).not.toHaveAttribute('open');
  });

  it('keeps Close and Escape guarded during a profile save', () => {
    const { onClose } = mount({ busy: true });
    expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled();
    fireEvent(screen.getByRole('dialog', { name: 'Model & settings' }), new Event('cancel', { cancelable: true }));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('shows preparation immediately and guards the draft until the save is accepted', async () => {
    // Promise.withResolvers is outside this app's ES2020 TypeScript target.
    let finish!: () => void;
    const operation = new Promise<void>(resolve => { finish = resolve; });
    const { onApply, onClose } = mount({ onApply: vi.fn(() => operation) });
    openOptions();
    const start = screen.getByRole('button', { name: 'Save profile & start' });
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    expect(onApply).toHaveBeenCalledOnce();
    expect(screen.getByRole('progressbar', { name: /Preparing model launch/ })).not.toHaveAttribute('value');
    expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled();
    fireEvent(screen.getByRole('dialog', { name: 'Model & settings' }), new Event('cancel', { cancelable: true }));
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => { finish(); });
  });

  it('exposes preflight progress and cancellation before a server starts', () => {
    const onCancelStart = vi.fn();
    const { onClose } = mount({ busy: true, liveState: 'stopped', preflightState: 'checking', onCancelStart });
    expect(screen.getByRole('progressbar', { name: /Checking the selected engine and model/ })).not.toHaveAttribute('value');
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancelStart).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
  });

  describe('focus after cancelling a pending start', () => {
    // The dialog stays open while its own start check runs and settles.
    let begin!: () => void;
    let settle!: () => void;
    function PendingStart() {
      const [busy, setBusy] = useState(false);
      begin = () => setBusy(true);
      settle = () => setBusy(false);
      return <ModelSettingsDialog open initialConfig={structuredClone(cfg)} mode="default" targetLabel="Default execution" initialSection="model"
        busy={busy} liveState="stopped" preflightState={busy ? 'checking' : undefined} onCancelStart={vi.fn()}
        onApply={vi.fn(async () => {})} onClose={vi.fn()} onProfileCommit={vi.fn()} onReloadProfile={vi.fn()} />;
    }
    const start = () => screen.getByRole('button', { name: 'Save profile & start' });
    const pending = async () => {
      render(<I18nProvider initialLocale="en"><PendingStart /></I18nProvider>);
      openOptions();
      await waitFor(() => expect(start()).toBeEnabled());
      act(() => begin());
      return screen.getByRole('button', { name: 'Cancel' });
    };

    it('returns from its removed Cancel to the start action instead of the page behind the dialog', async () => {
      const cancel = await pending();
      cancel.focus();
      fireEvent.click(cancel);
      act(() => settle());
      expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
      expect(start()).toBeEnabled();
      expect(start()).toHaveFocus();
    });

    it('keeps focus the user moved, and leaves focus alone when the start settles without its Cancel', async () => {
      const cancel = await pending();
      cancel.focus();
      fireEvent.click(cancel);
      const close = screen.getByRole('button', { name: 'Close' });
      const title = screen.getByRole('heading', { name: 'Model & settings' });
      title.focus();
      act(() => settle());
      expect(title).toHaveFocus();
      cleanup();
      await pending();
      (document.activeElement as HTMLElement | null)?.blur();
      act(() => settle());
      expect(start()).not.toHaveFocus();
      expect(close).not.toBeInTheDocument();
    });

    it('does not take focus from a dialog opened over it', async () => {
      const cancel = await pending();
      cancel.focus();
      fireEvent.click(cancel);
      const over = document.body.appendChild(document.createElement('dialog'));
      over.setAttribute('open', '');
      try {
        cancel.blur();
        act(() => settle());
        expect(start()).not.toHaveFocus();
      } finally { over.remove(); }
    });
  });

  it('reports preflight cancellation while preventing repeated cancellation', () => {
    mount({ busy: true, liveState: 'stopped', preflightState: 'cancelling', onCancelStart: vi.fn() });
    expect(screen.getByRole('progressbar', { name: /Cancelling model launch/ })).not.toHaveAttribute('value');
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
  });

  it('offers unloading instead of loading while the target holds a model', () => {
    // Launching again would race the process that is already up, so the footer
    // drops the start action entirely rather than leaving a dead button on it.
    const onStop = vi.fn();
    mount({ initialSection: 'tuning', liveState: 'running', liveConfig: cfg, onStop });
    expect(screen.queryByRole('button', { name: 'Save profile & restart' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save profile & start' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Unload' }));
    expect(onStop).toHaveBeenCalledOnce();
  });

  it('keeps the stop action visible but inert while the target is already shutting down', () => {
    mount({ initialSection: 'tuning', liveState: 'stopping', onStop: vi.fn() });
    expect(screen.getByRole('button', { name: 'Working' })).toBeDisabled();
  });

  it('restores the launch action once nothing is running', async () => {
    mount({ initialSection: 'tuning', liveState: 'stopped', onStop: vi.fn(), initialConfig: { ...cfg, active_backend: 'cpu', active_build: 'b123' } });
    expect(screen.queryByRole('button', { name: 'Unload' })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save profile & start' })).toBeEnabled());
  });

  it('withholds saving onto the profile the running server was started from', () => {
    // Overwriting it would leave the profile describing settings the live
    // process is not using; editing and saving elsewhere stay available.
    const source = captureProfile(cfg, 'Selected profile', 'global', 'Saved prompt');
    const application = materializeProfileApplication(cfg, 'Saved prompt', source);
    mount({ initialSection: 'sampling', liveState: 'running', liveConfig: cfg, onStop: vi.fn(),
      initialApplication: application, liveApplication: application,
      initialConfig: { ...cfg, settings_profiles: { ...emptyProfileLibrary(), entries: [source], applied: { [profileTargetKey(cfg.active_model)]: application } } } });
    fireEvent.change(numeric('temperature'), { target: { value: '0.9' } });
    expect(screen.getByRole('button', { name: 'Save profile' })).toBeDisabled();
    expect(screen.getByText('The running model was started from this profile. Stop it, or save to another profile, to change these settings.')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /^Choose profile/ }));
    expect(screen.getByRole('button', { name: 'Save profile' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save as new' })).toBeEnabled();
  });

  it('leaves inherited numeric and text values unchanged when navigating through their inputs', async () => {
    const { onClose, onApply } = mount({ initialSection: 'tuning', initialConfig: { ...cfg, ngl: 12, runtime_defaults: ['ngl', 'temperature', 'reasoning_budget_message'], reasoning_budget_message: 'old value' } });
    await waitFor(() => expect(api.rtList).toHaveBeenCalled());
    expect(numeric('ngl')).toHaveValue(99);
    expect(numeric('ngl')).toBeEnabled();
    fireEvent.focus(numeric('ngl')); fireEvent.blur(numeric('ngl'));
    fireEvent.pointerUp(document.querySelector('input[id$="-ngl-range"]')!);
    fireEvent.focus(numeric('temperature')); fireEvent.blur(numeric('temperature'));
    const message = document.querySelector<HTMLInputElement>('input[id$="-reasoning-budget-message"]')!;
    expect(message).toHaveValue('');
    fireEvent.focus(message); fireEvent.blur(message);
    expect(screen.queryByRole('button', { name: /Set custom value/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(onApply).not.toHaveBeenCalled();
    expect(screen.queryByText('Discard unsaved changes?')).not.toBeInTheDocument();
  });

  it('edits and resets inherited options directly while preserving defaults for other fields', async () => {
    const { onProfileCommit } = mount({ initialSection: 'tuning', initialConfig: { ...cfg, runtime_defaults: ['ngl', 'temperature'] } });
    await waitFor(() => expect(api.rtList).toHaveBeenCalled());
    fireEvent.change(numeric('ngl'), { target: { value: '-' } });
    expect(screen.getByRole('button', { name: 'Save profile' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /Reset GPU layers.*to default/ }));
    expect(numeric('ngl')).toHaveValue(99);
    expect(numeric('ngl')).toBeEnabled();
    fireEvent.change(numeric('ngl'), { target: { value: '25' } });
    fireEvent.blur(numeric('ngl'));
    expect(screen.getAllByRole('button', { name: 'Save profile' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(onProfileCommit).toHaveBeenCalledWith(match.objectContaining({ ngl: 25, runtime_defaults: ['temperature'] }), match.objectContaining({ application: match.objectContaining({ settings: match.objectContaining({ ngl: 25 }) }) }), true));
  });

  it('starts with no model selected and restores the saved model settings on explicit choice', async () => {
    const saved = { ...cfg, ctx_size: 12288, mmproj: 'models/projector.gguf' };
    const { onApply } = mount({ initialConfig: saved, requireModelSelection: true });
    expect(screen.getByRole('dialog', { name: 'Model & settings' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Choose model' })).toBeVisible();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    const first = await screen.findByRole('button', { name: /a.gguf/ });
    const second = await screen.findByRole('button', { name: /b.gguf/ });
    expect(first).toHaveAttribute('aria-pressed', 'false');
    expect(second).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByRole('button', { name: 'Save profile & start' })).not.toBeInTheDocument();
    fireEvent.click(first);
    expect(first).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('button', { name: 'Save profile & start' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Continue to options' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save profile & start' }));
    await waitFor(() => expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ active_model: saved.active_model, ctx_size: 12288, mmproj: saved.mmproj }), 'start', expect.any(Object)));
    expect(saved.active_model).toBe('models/a.gguf');
  });

  it('automatically selects an installed managed runtime but leaves navigation and saving explicit', async () => {
    const { onApply, onProfileCommit } = mount({ initialConfig: { ...cfg, active_backend: '', active_build: '' } });
    await waitFor(() => expect(screen.getByRole('radio', { name: /^b123/ })).toBeChecked());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Continue to profile' })).toBeEnabled());
    expect(screen.queryByRole('combobox', { name: 'Runtime' })).not.toBeInTheDocument();
    const options = within(screen.getByRole('group', { name: 'Runtime' })).getAllByRole('radio').map(option => option.closest('label')?.textContent?.trim() ?? '');
    expect(options.some(option => /^b123 \(b123-cpu\)\s+cpu\s+Installed by AioLM/.test(option))).toBe(true);
    expect(options.some(option => /system/i.test(option))).toBe(false);
    expect(screen.queryByRole('button', { name: 'Save profile & start' })).not.toBeInTheDocument();
    expect(screen.queryByText('No runtime is selected.')).not.toBeInTheDocument();
    expect(onApply).not.toHaveBeenCalled();
    expect(onProfileCommit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Continue to profile' }));
    expect(screen.getByRole('heading', { name: 'Choose profile' })).toBeVisible();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    expect(onApply).not.toHaveBeenCalled();
    expect(onProfileCommit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Continue to model' }));
    expect(screen.getByRole('heading', { name: 'Choose model' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Save profile & start' })).not.toBeInTheDocument();
    const nextOptions = screen.getByRole('button', { name: 'Continue to options' });
    expect(nextOptions).toBeEnabled();
    expect(nextOptions).toHaveClass('app-button--primary');
    fireEvent.click(nextOptions);
    expect(screen.getByRole('heading', { name: 'Adjust options' })).toBeVisible();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save profile & start' })).toBeEnabled());
    expect(onApply).not.toHaveBeenCalled();
    expect(onProfileCommit).not.toHaveBeenCalled();
  });

  it('reports a selected runtime as missing when the installed list loads empty', async () => {
    // An empty list is a real answer — nothing installed — not a list that has
    // not loaded yet, so the selected runtime must be reported as missing.
    vi.mocked(api.rtList).mockResolvedValueOnce([]);
    mount();
    expect(await screen.findByText('This runtime is not ready to use. Check it in runtime management, install it if needed, or select another runtime.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Save profile & start' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Continue to options' }));
    expect(screen.getByRole('button', { name: 'Save profile & start' })).toBeDisabled();
  });

  it.each(['llama.cpp', 'vllm', 'mlx-vlm'] as const)('waits for the %s inventory before reporting a selected runtime as missing', async provider => {
    let finish!: () => void;
    const validateOptions = vi.fn(async () => []);
    if (provider === 'llama.cpp') {
      vi.mocked(api.rtList).mockReturnValueOnce(new Promise(resolve => {
        finish = () => resolve([{ backend: 'cpu', build: 'b123', dir: 'runtime', size_mb: 30 }]);
      }));
    } else {
      vi.spyOn(api, 'providerCatalog').mockResolvedValue([{ id: provider, engine: provider, server: 'synthetic', availability: { supported: true, detail: '' }, options: [] }]);
      vi.spyOn(api, 'providerOptionIssues').mockImplementation(validateOptions);
      vi.spyOn(api, 'providerRuntimeOptions').mockResolvedValue([]);
      vi.spyOn(api, 'providerRuntimes').mockReturnValue(new Promise(resolve => {
        finish = () => resolve([{ id: 'synthetic', provider, engine: provider, server: 'synthetic', accelerator: 'synthetic', installation: 'external', location: 'runtime', available: true, problems: [] }]);
      }));
    }
    const { onApply, onProfileCommit } = mount({ initialSection: 'gpu', initialConfig: {
      ...cfg, active_provider: provider, active_runtime: provider === 'llama.cpp' ? '' : 'synthetic',
    } });
    await waitFor(() => expect(api.deviceProfile).toHaveBeenCalled());
    // Inventory is the gate under test; settle unrelated option validation first.
    if (provider !== 'llama.cpp') await waitFor(() => expect(validateOptions).toHaveBeenCalled());
    expect(screen.queryByText('The selected runtime is not ready to use. You can save these settings, but check it in runtime management and install it if needed before starting.')).not.toBeInTheDocument();
    expect(screen.queryByText('This runtime is not ready to use. Check it in runtime management, install it if needed, or select another runtime.')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save profile & start' })).toBeDisabled();
    expect(onApply).not.toHaveBeenCalled();
    expect(onProfileCommit).not.toHaveBeenCalled();
    await act(async () => { finish(); });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save profile & start' })).toBeEnabled());
    expect(screen.queryByText('The selected runtime is not ready to use. You can save these settings, but check it in runtime management and install it if needed before starting.')).not.toBeInTheDocument();
  });

  it.each(['vllm', 'mlx-vlm'] as const)('automatically selects an installed %s runtime without applying or persisting it', async provider => {
    vi.spyOn(api, 'providerCatalog').mockResolvedValue([{ id: provider, engine: provider, server: 'synthetic', availability: { supported: true, detail: '' }, options: [] }]);
    vi.spyOn(api, 'providerRuntimes').mockResolvedValue([{ id: 'synthetic', provider, engine: provider, server: 'synthetic', accelerator: 'synthetic', installation: 'external', location: 'runtime', available: true, problems: [] }]);
    vi.spyOn(api, 'providerOptionIssues').mockResolvedValue([]);
    vi.spyOn(api, 'providerRuntimeOptions').mockResolvedValue([]);
    const { onApply, onProfileCommit } = mount({ initialSection: 'runtime', initialConfig: { ...cfg, active_provider: provider, active_runtime: '' } });
    await waitFor(() => expect(screen.getByRole('radio', { name: /^synthetic\s+synthetic\s+Registered installation/ })).toBeChecked());
    expect(screen.queryByText('No runtime is selected.')).not.toBeInTheDocument();
    expect(screen.queryByText('The selected runtime is not ready to use. You can save these settings, but check it in runtime management and install it if needed before starting.')).not.toBeInTheDocument();
    expect(screen.queryByText('This runtime is not ready to use. Check it in runtime management, install it if needed, or select another runtime.')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Continue to profile' })).toBeEnabled());
    expect(screen.queryByRole('button', { name: 'Save profile & start' })).not.toBeInTheDocument();
    expect(onApply).not.toHaveBeenCalled();
    expect(onProfileCommit).not.toHaveBeenCalled();
  });

  it.each(['vllm', 'mlx-vlm'] as const)('reports a missing %s runtime after its inventory successfully loads empty', async provider => {
    vi.spyOn(api, 'providerCatalog').mockResolvedValue([{ id: provider, engine: provider, server: 'synthetic', availability: { supported: true, detail: '' }, options: [] }]);
    vi.spyOn(api, 'providerRuntimes').mockResolvedValue([]);
    vi.spyOn(api, 'providerOptionIssues').mockResolvedValue([]);
    vi.spyOn(api, 'providerRuntimeOptions').mockResolvedValue([]);
    const { onApply } = mount({ initialSection: 'runtime', initialConfig: { ...cfg, active_provider: provider, active_runtime: 'synthetic' } });
    expect(await screen.findByText('The selected runtime is not ready to use. You can save these settings, but check it in runtime management and install it if needed before starting.')).toBeVisible();
    openOptions();
    expect(screen.getByText('This runtime is not ready to use. Check it in runtime management, install it if needed, or select another runtime.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save profile & start' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Save profile & start' }));
    expect(onApply).not.toHaveBeenCalled();
  });

  it('keeps a registered but unprobed runtime blocked without describing it as uninstalled', async () => {
    const provider = 'custom.unprobed';
    const entry: api.RuntimeInstance = { provider, id: 'build-one', engine: 'external', server: 'openai-v1',
      accelerator: '', installation: 'external', location: 'synthetic-runtime', available: false, problems: [] };
    const initialConfig: api.AppConfig = { ...cfg, active_provider: provider, active_runtime: entry.id, active_backend: '', active_build: '' };
    const before = structuredClone({ entry, initialConfig });
    vi.spyOn(api, 'providerCatalog').mockResolvedValue([{ id: provider, engine: 'Synthetic engine', server: 'openai-v1', availability: { supported: true, detail: '' }, options: [] }]);
    vi.spyOn(api, 'providerRuntimes').mockResolvedValue([entry]);
    const { onApply, onProfileCommit, getSaved } = mount({ initialSection: 'runtime', initialConfig });
    const selected = await screen.findByRole('radio', { name: /build-one/ });
    expect(selected).toBeChecked(); expect(selected).toBeDisabled();
    expect(await screen.findByText('The selected runtime is not ready to use. You can save these settings, but check it in runtime management and install it if needed before starting.')).toBeVisible();
    openOptions();
    expect(screen.getByText('This runtime is not ready to use. Check it in runtime management, install it if needed, or select another runtime.')).toBeVisible();
    const start = screen.getByRole('button', { name: 'Save profile & start' });
    expect(start).toBeDisabled(); fireEvent.click(start);
    expect(onApply).not.toHaveBeenCalled(); expect(onProfileCommit).not.toHaveBeenCalled();
    expect(getSaved()).toEqual(before.initialConfig);
    expect({ entry, initialConfig }).toEqual(before);
  });

  it('keeps numeric edits out of persistence until apply, and discards them on cancel', async () => {
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const { onApply, onClose } = mount({ initialSection: 'tuning' });
    await waitFor(() => expect(api.rtList).toHaveBeenCalled());
    fireEvent.change(numeric('ctx_size'), { target: { value: '8192' } });
    fireEvent.blur(numeric('ctx_size'));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.getByText('Discard unsaved changes?')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(onApply).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
  });

  it('cancels only the discard modal and returns focus without losing the draft', async () => {
    const { onApply, onClose } = mount({ initialSection: 'tuning' });
    await waitFor(() => expect(api.rtList).toHaveBeenCalled());
    fireEvent.change(numeric('ctx_size'), { target: { value: '8192' } });
    const close = screen.getByRole('button', { name: 'Close' });
    close.focus();
    fireEvent.click(close);
    const confirmation = screen.getByRole('dialog', { name: 'Discard unsaved changes?' });
    await waitFor(() => expect(within(confirmation).getByRole('button', { name: 'Keep editing' })).toHaveFocus());
    expect(confirmation.closest('[inert]')).toBeNull();
    fireEvent(confirmation, new Event('cancel', { bubbles: true, cancelable: true }));
    expect(screen.queryByRole('dialog', { name: 'Discard unsaved changes?' })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Model & settings' })).toBeVisible();
    expect(numeric('ctx_size')).toHaveValue(8192);
    expect(close).toHaveFocus();
    expect(onApply).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('keeps the selected profile options while restoring remembered model companions without changing the first model', async () => {
    rememberExecution({ ...cfg, active_model: 'models/b.gguf', ctx_size: 16384, mmproj: 'models/b-mmproj.gguf', chat_options: { stop: ['synthetic-stop'] } });
    const stored = localStorage.getItem('aiolm-model-execution');
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const { onProfileCommit } = mount();
    fireEvent.click(await screen.findByRole('button', { name: /b.gguf/ }));
    expect(screen.getByRole('heading', { name: 'Choose model' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Continue to options' }));
    expect(screen.getByRole('heading', { name: 'Adjust options' })).toBeVisible();
    expect(numeric('ctx_size').value).toBe('4096');
    expect(screen.getByRole('combobox', { name: /^--mmproj\b/ })).toHaveValue('models/b-mmproj.gguf');
    fireEvent.change(numeric('ctx_size'), { target: { value: '12288' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(onProfileCommit).toHaveBeenCalledOnce());
    expect(onProfileCommit).toHaveBeenCalledWith(expect.objectContaining({ active_model: 'models/b.gguf', ctx_size: 12288, mmproj: 'models/b-mmproj.gguf' }), expect.any(Object), true);
    expect(cfg.ctx_size).toBe(4096);
    expect(localStorage.getItem('aiolm-model-execution')).toBe(stored);
    expect(writes).not.toHaveBeenCalled();
  });

  it('keeps invalid numbers and failed profile saves editable for retry', async () => {
    let persisted: api.AppConfig = structuredClone(cfg);
    const onProfileCommit = vi.fn<ModelSettingsDialogProps['onProfileCommit']>(async (draft, edit) => {
      persisted = { ...draft, settings_profiles: mergeProfileEditor(persisted, edit, 'default') };
      return { config: persisted, application: appliedProfile(persisted)! };
    }).mockRejectedValueOnce(new Error('Synthetic save failure'));
    const { onApply, onClose } = mount({ initialSection: 'tuning', onProfileCommit });
    fireEvent.change(numeric('ctx_size'), { target: { value: '-' } });
    expect(screen.getByRole('button', { name: 'Save profile' })).toBeDisabled();
    fireEvent.change(numeric('ctx_size'), { target: { value: '8192' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Error: Synthetic save failure')).toBeVisible();
    expect(numeric('ctx_size').value).toBe('8192');
    expect(screen.getByRole('button', { name: 'Save profile' })).toBeEnabled();
    expect(screen.getByRole('heading', { name: 'Recovered profile · Editing' })).toBeVisible();
    expect(persisted.ctx_size).toBe(cfg.ctx_size);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Recovered profile' })).toBeVisible());
    expect(persisted.ctx_size).toBe(8192);
    expect(screen.queryByText('Error: Synthetic save failure')).not.toBeInTheDocument();
    expect(onProfileCommit).toHaveBeenCalledTimes(2);
    expect(onApply).not.toHaveBeenCalled(); expect(onClose).not.toHaveBeenCalled();
  });

  it('applies benchmark edits immediately without saving the profile and diffs reopened overrides against baselineConfig', async () => {
    const source = captureProfile(cfg, 'Selected profile', 'global', 'Saved prompt');
    const application = materializeProfileApplication(cfg, 'Saved prompt', source);
    const withProfile: api.AppConfig = {
      ...cfg,
      ctx_size: 4096,
      settings_profiles: { ...emptyProfileLibrary(), entries: [source], applied: { [profileTargetKey(cfg.active_model)]: application } },
    };
    const first = mount({ mode: 'benchmark', initialSection: 'tuning', initialConfig: withProfile, initialApplication: application });
    fireEvent.change(numeric('ctx_size'), { target: { value: '16384' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply to benchmark' }));
    await waitFor(() => expect(first.onApply).toHaveBeenCalledOnce());
    expect(first.onApply).toHaveBeenCalledWith(expect.objectContaining({ ctx_size: 16384 }), 'apply', expect.any(Object));
    expect(first.onProfileCommit).not.toHaveBeenCalled();
    cleanup();

    const reopened = mount({
      mode: 'benchmark',
      initialSection: 'tuning',
      initialConfig: { ...withProfile, ctx_size: 16384 },
      baselineConfig: withProfile,
      initialApplication: application,
    });
    expect(numeric('ctx_size')).toHaveValue(16384);
    expect(screen.getByRole('heading', { name: 'Selected profile · Editing' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog', { name: 'Discard unsaved changes?' })).not.toBeInTheDocument();
    expect(reopened.onClose).toHaveBeenCalledOnce();
    cleanup();

    mount({
      mode: 'benchmark',
      initialSection: 'tuning',
      initialConfig: { ...withProfile, ctx_size: 16384 },
      baselineConfig: withProfile,
      initialApplication: application,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    const confirm = screen.getByRole('dialog', { name: 'Save these changes to “Selected profile”?' });
    expect(confirm).not.toHaveTextContent('Nothing in this profile would change.');
    expect(confirm).toHaveTextContent('16384');
  });

  it('keeps benchmark runtime selection, omitted sentinels, and hidden request options out of profile diffs', async () => {
    const baseDefault = defaultSettingsProfile();
    const defaultWithCustomTemp: SettingsProfile = {
      ...baseDefault,
      settings: {
        ...baseDefault.settings,
        temperature: 0.4,
        top_p: 0.7,
        spec_type: 'none',
        runtime_defaults: DEFAULT_PROFILE_KEYS.filter(key =>
          RUNTIME_DEFAULT_KEYS.includes(key) && !['temperature', 'top_p', 'spec_type'].includes(key),
        ),
      },
      system_prompt: 'Saved chat instructions',
    };
    const unselectedBenchmark: api.AppConfig = {
      ...cfg,
      active_backend: '',
      active_build: '',
      active_model: '',
      temperature: 0.4,
      top_p: 0.7,
      spec_type: 'none',
      runtime_defaults: [...(defaultWithCustomTemp.settings.runtime_defaults ?? [])],
      settings_profiles: {
        ...emptyProfileLibrary(),
        default_profile_id: defaultWithCustomTemp.id,
        entries: [defaultWithCustomTemp],
      },
    };
    mount({ mode: 'benchmark', targetLabel: 'Benchmark target', initialSection: 'runtime', initialConfig: unselectedBenchmark });
    await waitFor(() => expect(screen.getByRole('radio', { name: /^b123/ })).toBeChecked());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Continue to profile' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Continue to profile' }));

    const current = within(screen.getByRole('region', { name: 'Current values' }));
    expect(current.queryByText('Sampling')).not.toBeInTheDocument();
    expect(current.queryByText('Temperature')).not.toBeInTheDocument();
    expect(current.queryByText('System prompt')).not.toBeInTheDocument();
    expect(current.queryByText('Runtime')).not.toBeInTheDocument();
    expect(current.queryByText('Runtime build')).not.toBeInTheDocument();
    expect(current.queryByText('Saved chat instructions')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Reset options to defaults' }));
    expect(current.getByRole('status')).toHaveTextContent('Options already use defaults.');
    expect(screen.queryByRole('heading', { name: 'Default · Editing' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    const confirm = screen.getByRole('dialog', { name: 'Save these changes to “Default”?' });
    expect(within(confirm).getByText('Nothing in this profile would change.')).toBeVisible();
    expect(confirm).not.toHaveTextContent('Runtime');
    expect(confirm).not.toHaveTextContent('Runtime build');
    expect(confirm).not.toHaveTextContent('Speculative decoding');
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }));

    fireEvent.click(screen.getByRole('button', { name: 'Continue to model' }));
    expect(screen.getByRole('heading', { name: 'Choose model' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Continue to options' }));
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    expect(screen.queryByText('Temperature')).not.toBeInTheDocument();
    expect(screen.queryByText('Reasoning effort')).not.toBeInTheDocument();
  });

  it('omits launch, stop, and benchmark-apply actions at the model selection step and promotes Continue to options', async () => {
    mount({ initialSection: 'model' }, 'ko');
    const koNext = screen.getByRole('button', { name: '실행 옵션 조정' });
    expect(koNext).toHaveClass('app-button--primary');
    expect(screen.queryByRole('button', { name: '프로필 저장 후 실행' })).not.toBeInTheDocument();
    fireEvent.click(koNext);
    expect(screen.getByRole('heading', { name: '실행 옵션' })).toBeVisible();
    await waitFor(() => expect(screen.getByRole('button', { name: '프로필 저장 후 실행' })).toBeVisible());
    cleanup();

    mount({ initialSection: 'model', liveState: 'running', liveConfig: cfg, onStop: vi.fn(), onStartNew: vi.fn() });
    expect(screen.queryByRole('button', { name: 'Unload' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Run as new session' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue to options' })).toHaveClass('app-button--primary');
    cleanup();

    mount({ initialSection: 'model', mode: 'benchmark' });
    expect(screen.queryByRole('button', { name: 'Apply to benchmark' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue to options' })).toHaveClass('app-button--primary');
    fireEvent.click(screen.getByRole('button', { name: 'Continue to options' }));
    expect(screen.getByRole('button', { name: 'Apply to benchmark' })).toBeVisible();
  });
});
