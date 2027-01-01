import { cfg, mount, numeric, openModel, openOptions } from '@/testing/modelSettingsDialog';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { captureProfile, defaultSettingsProfile, emptyProfileLibrary, materializeProfileApplication, profileTargetKey } from '@/shared/config/profiles/settingsProfiles';
import * as api from '@/shared/api';
import { settingsFlowCopy } from '@/shared/i18n/copy/settingsFlowCopy';
import { effectiveSchema, schemaOption } from '@/testing/effectiveSchema';

const match: { objectContaining: (value: Record<string, unknown>) => unknown } = expect;
// Each file keeps isolated mocks and the original semantic journeys.
describe('model settings editor', { timeout: 45000 }, () => {
  beforeEach(() => { localStorage.clear(); vi.restoreAllMocks(); });
  it('keeps profile-library preparation bounded while editing a model option with many saved profiles', () => {
    const base = captureProfile(cfg, 'Saved settings', 'global', 'Keep these instructions');
    const entries = [defaultSettingsProfile(), ...Array.from({ length: 64 }, (_, index) => ({
      ...base, id: `saved-${index}`, name: `Saved settings ${index}`,
    }))];
    const library = { ...emptyProfileLibrary(), entries };
    const before = structuredClone(library);
    mount({ initialSection: 'tuning', initialConfig: { ...cfg, settings_profiles: library } });
    const clone = vi.spyOn(globalThis, 'structuredClone');
    fireEvent.change(numeric('ctx_size'), { target: { value: '8192' } });
    const libraryCopies = clone.mock.calls.filter(([value]) =>
      value && typeof value === 'object' && 'entries' in value && Array.isArray(value.entries) && value.entries.length >= entries.length);
    expect(libraryCopies).toHaveLength(0);
    expect(numeric('ctx_size')).toHaveValue(8192);
    expect(library).toEqual(before);
  });
  it('guides ordinary entry through runtime and profile before exposing option editors', async () => {
    const { onApply, onProfileCommit } = mount({ initialSection: undefined });
    expect(screen.getByRole('heading', { name: 'Choose runtime' })).toBeVisible();
    expect(document.querySelector('.model-settings-target')).not.toBeInTheDocument();
    expect(document.querySelector('.model-settings-header')).not.toHaveTextContent('a.gguf');
    expect(screen.queryByRole('combobox', { name: 'Settings profiles' })).not.toBeInTheDocument();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Continue to profile' }));
    expect(screen.getByRole('heading', { name: 'Choose profile' })).toBeVisible();
    expect(document.querySelector('.model-settings-target')).not.toBeInTheDocument();
    expect(document.querySelector('.model-settings-header')).not.toHaveTextContent('a.gguf');
    expect(screen.queryByRole('combobox', { name: 'Settings profiles' })).not.toBeInTheDocument();
    expect(document.querySelector('.settings-profile-chips')).toBeVisible();
    expect(screen.queryByRole('combobox', { name: 'Runtime' })).not.toBeInTheDocument();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Continue to model' }));
    expect(screen.getByRole('heading', { name: 'Choose model' })).toBeVisible();
    // The list itself marks the chosen model, so the header does not repeat it.
    expect(document.querySelector('.model-settings-target')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Model path' })).toBeVisible();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Runtime' })).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Settings profiles' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Continue to options' }));
    expect(screen.getByRole('heading', { name: 'Adjust options' })).toBeVisible();
    expect(document.querySelector('.model-settings-target')).toHaveTextContent('a.gguf');
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Runtime' })).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Settings profiles' })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
    expect(onApply).not.toHaveBeenCalled(); expect(onProfileCommit).not.toHaveBeenCalled();
  });
  it('loads a model after option adjustments without a discard prompt and keeps the adjusted value', async () => {
    mount({ initialSection: 'tuning', initialConfig: { ...cfg, active_model: '' } });
    await waitFor(() => expect(api.rtList).toHaveBeenCalled());
    // No model is selected yet; the adjustment below belongs to the profile
    // draft and must survive the first model selection untouched.
    fireEvent.change(numeric('ctx_size'), { target: { value: '8192' } });
    fireEvent.blur(numeric('ctx_size'));
    fireEvent.click(screen.getByRole('button', { name: 'Back to model' }));
    const model = await screen.findByRole('button', { name: /^a\.gguf/ });
    fireEvent.click(model);
    expect(screen.queryByRole('dialog', { name: 'Discard unsaved changes?' })).not.toBeInTheDocument();
    await waitFor(() => expect(model).toHaveAttribute('aria-pressed', 'true'));
    expect(screen.getByRole('heading', { name: 'Choose model' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Continue to options' }));
    expect(screen.getByRole('heading', { name: 'Adjust options' })).toBeVisible();
    expect(numeric('ctx_size')).toHaveValue(8192);
    expect(screen.queryByRole('dialog', { name: 'Discard unsaved changes?' })).not.toBeInTheDocument();
  });
  it('blocks profile and option navigation until an installed runtime is automatically selected', async () => {
    vi.mocked(api.rtProbe).mockClear();
    mount({ initialConfig: { ...cfg, active_backend: '', active_build: '' }, initialSection: 'advanced', onManageRuntimes: vi.fn() });
    expect(screen.getByRole('heading', { name: 'Choose runtime' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Continue to profile' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /^Choose profile/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /^Adjust options/ })).toBeDisabled();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Manage runtimes' })).toBeEnabled();
    await waitFor(() => expect(screen.getByRole('radio', { name: /^b123/ })).toBeChecked());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Continue to profile' })).toBeEnabled());
    await waitFor(() => expect(api.rtProbe).toHaveBeenCalledWith('cpu', 'b123'));
    expect(vi.mocked(api.rtProbe).mock.calls.filter(([backend, build]) => !backend || !build)).toEqual([]);
    expect(screen.getByRole('heading', { name: 'Choose runtime' })).toBeVisible();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
  });

  it('keeps the option draft on backward navigation and confirms before replacing it with another profile', async () => {
    const alternate = captureProfile({ ...cfg, ctx_size: 12288 }, 'Alternate settings', 'global', '');
    const { onProfileCommit } = mount({ initialSection: 'tuning', initialConfig: { ...cfg,
      settings_profiles: { ...emptyProfileLibrary(), entries: [defaultSettingsProfile(), alternate] } } });
    fireEvent.change(numeric('ctx_size'), { target: { value: '8192' } });
    fireEvent.blur(numeric('ctx_size'));
    fireEvent.click(screen.getByRole('button', { name: /^Choose profile/ }));
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Alternate settings' }));
    expect(screen.getByRole('button', { name: 'Continue to model' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Select this profile' }));
    expect(screen.getByText('Discard unsaved changes?')).toBeVisible();
    expect(onProfileCommit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    await waitFor(() => expect(screen.queryByText('Discard unsaved changes?')).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: /^Adjust options/ }));
    expect(numeric('ctx_size')).toHaveValue(8192);
    expect(numeric('ctx_size')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /^Choose profile/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Alternate settings' }));
    fireEvent.click(screen.getByRole('button', { name: 'Select this profile' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Preview' })).not.toBeInTheDocument());
    expect(onProfileCommit).not.toHaveBeenCalled();
    openOptions();
    expect(numeric('ctx_size')).toHaveValue(12288);
    expect(screen.queryByRole('combobox', { name: 'Settings profiles' })).not.toBeInTheDocument();
  });
  it('focuses the new stage heading and exposes the current stage to assistive technology', async () => {
    mount({ initialSection: undefined });
    const stage = document.querySelector<HTMLElement>('.model-settings-body')!;
    stage.scrollTo = ((options: ScrollToOptions) => { stage.scrollTop = options.top ?? stage.scrollTop; }) as typeof stage.scrollTo;
    // The new stage arrives focused and at its top in the same update, before a
    // frame can paint it elsewhere and move what the next pointer press aims at.
    const navigate = (button: string | RegExp, heading: string) => {
      stage.scrollTop = 302;
      fireEvent.click(screen.getByRole('button', { name: button }));
      expect(screen.getByRole('heading', { name: heading })).toHaveFocus();
      expect(stage.scrollTop).toBe(0);
    };
    expect(screen.getByRole('button', { name: /^Choose runtime/ })).toHaveAttribute('aria-current', 'step');
    navigate('Continue to profile', 'Choose profile');
    expect(screen.getByRole('button', { name: /^Choose profile/ })).toHaveAttribute('aria-current', 'step');
    navigate('Continue to model', 'Choose model');
    expect(screen.getByRole('button', { name: /^Choose model/ })).toHaveAttribute('aria-current', 'step');
    navigate('Continue to options', 'Adjust options');
    expect(screen.getByRole('button', { name: /^Adjust options/ })).toHaveAttribute('aria-current', 'step');
    navigate('Back to model', 'Choose model');
    navigate('Back to profile', 'Choose profile');
    // A control used once the stage has arrived keeps its focus in later frames.
    const chip = document.querySelector<HTMLButtonElement>('.settings-profile-chip')!;
    chip.focus();
    await act(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    expect(chip).toHaveFocus();
    navigate(/^Choose runtime/, 'Choose runtime');
  });
  it('keeps focused controls visible after browser focus scrolling without following a newer focus target or another dialog', async () => {
    mount({ initialSection: undefined });
    openOptions();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Adjust options' })).toHaveFocus());
    const outer = document.querySelector<HTMLElement>('.model-settings-main')!;
    outer.style.overflowY = 'auto';
    Object.defineProperty(outer, 'scrollHeight', { configurable: true, value: 2400 });
    Object.defineProperty(outer, 'clientHeight', { configurable: true, value: 330 });
    const rect = (top: number, height: number) => ({ top, height, bottom: top + height, left: 0, right: 344, width: 344, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    const field = numeric('ctx_size');
    const save = screen.getByRole('button', { name: 'Save profile' });
    const back = screen.getByRole('button', { name: 'Back to model' });
    // jsdom has no layout. Controls in the region move with its scroll; the footer below it does not.
    const at = new Map<Element, () => DOMRect>([
      [outer, () => rect(8, 330)],
      [field, () => rect(720 - outer.scrollTop, 34)],
      [save, () => rect(300 - outer.scrollTop, 32)],
      [back, () => rect(380, 36)],
    ]);
    const prototype: { getBoundingClientRect: (this: HTMLElement) => DOMRect } = HTMLElement.prototype;
    const originalRect = prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) { return at.get(this)?.() ?? originalRect.call(this); };
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0;
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(callback => {
      const id = ++frameId; frames.set(id, callback); return id;
    });
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(id => { frames.delete(id); });
    const flush = () => act(() => {
      const pending = [...frames.values()]; frames.clear(); pending.forEach(callback => callback(0));
    });
    const visible = (element: HTMLElement) => {
      const box = outer.getBoundingClientRect(); const control = element.getBoundingClientRect();
      return control.top >= box.top && control.bottom <= box.bottom;
    };
    try {
      outer.scrollTop = 600;
      act(() => field.focus());
      // WebKit can overwrite the React focus handler's scroll before the next frame.
      outer.scrollTop = 700;
      flush();
      expect(field).toHaveFocus();
      expect(visible(field)).toBe(true);
      outer.scrollTop = 600;
      act(() => save.focus());
      flush();
      expect(save).toHaveFocus();
      expect(visible(save)).toBe(true);
      // The footer's actions sit below the scrolled region.
      const before = outer.scrollTop;
      act(() => back.focus());
      flush();
      expect(outer.scrollTop).toBe(before);
      outer.scrollTop = 600;
      act(() => field.focus());
      outer.scrollTop = 700;
      // A newer focus target owns focus before the pending reveal runs.
      act(() => back.focus());
      flush();
      expect(back).toHaveFocus();
      expect(outer.scrollTop).toBe(700);
      outer.scrollTop = 600;
      act(() => field.focus());
      outer.scrollTop = 700;
      const overlay = document.createElement('dialog');
      document.body.append(overlay);
      overlay.showModal();
      try {
        flush();
        expect(outer.scrollTop).toBe(700);
      } finally { overlay.close(); overlay.remove(); }
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalRect;
      vi.restoreAllMocks();
    }
  });
  it('shows saved values against remembered edits when saving after an engine roundtrip', async () => {
    mount({ initialSection: 'sampling', initialConfig: { ...cfg, chat_options: { min_p: 0.05 } } });
    fireEvent.click(screen.getByText('More llama.cpp sampling controls', { selector: 'summary' }));
    fireEvent.change(numeric('min_p'), { target: { value: '0.2' } });
    fireEvent.blur(numeric('min_p'));
    fireEvent.change(numeric('ctx_size'), { target: { value: '12288' } });
    fireEvent.blur(numeric('ctx_size'));
    fireEvent.click(screen.getByRole('button', { name: /^Choose runtime/ }));
    fireEvent.click(screen.getByRole('radio', { name: 'vLLM' }));
    fireEvent.click(screen.getByRole('radio', { name: 'llama.cpp' }));
    openOptions();
    expect(numeric('ctx_size')).toHaveValue(12288);
    expect(numeric('min_p')).toHaveValue(0.2);
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    const confirmation = screen.getByRole('dialog', { name: /Save these changes to/ });
    const context = within(confirmation).getByText('Context size').closest('div')!;
    expect(context.querySelector('.settings-profile-change-before')).toHaveTextContent(String(cfg.ctx_size));
    expect(context.querySelector('.settings-profile-change-after')).toHaveTextContent('12288');
    const minP = within(confirmation).getByText(/Min P$/).closest('div')!;
    expect(minP.querySelector('.settings-profile-change-before')).toHaveTextContent('0.05');
    expect(minP.querySelector('.settings-profile-change-after')).toHaveTextContent('0.2');
  });

  it('shows only the chosen external engine profiles and reconfirms after changing runtime builds', async () => {
    const provider = 'custom.new-engine';
    const selected: api.AppConfig = { ...cfg, active_provider: provider, active_runtime: 'build-one' };
    const own = captureProfile(selected, 'New engine profile', 'global', '');
    const other = captureProfile(cfg, 'Other engine profile', 'global', '');
    vi.spyOn(api, 'providerCatalog').mockResolvedValue([{ id: provider, engine: 'New engine', server: 'openai-v1', availability: { supported: true, detail: '' }, options: [] }]);
    vi.spyOn(api, 'providerRuntimes').mockResolvedValue(['build-one', 'build-two'].map(id => ({
      id, provider, engine: 'New engine', server: 'openai-v1', accelerator: 'synthetic', installation: 'external', location: 'synthetic', available: true, problems: [],
    })));
    const { onApply, onProfileCommit } = mount({ initialSection: undefined, initialConfig: { ...selected,
      settings_profiles: { ...emptyProfileLibrary(), entries: [own, other] } } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue to profile' }));
    expect(screen.getByRole('button', { name: /^New engine profile/ })).toBeVisible();
    expect(screen.queryByRole('button', { name: /^Other engine profile/ })).not.toBeInTheDocument();
    openOptions();
    fireEvent.click(screen.getByRole('button', { name: /^Choose runtime/ }));
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Choose runtime' })).toHaveFocus());
    await screen.findByRole('radio', { name: /^build-two\s+synthetic\s+Registered installation/ });
    expect(screen.getByRole('radio', { name: /^build-two/ })).toBeEnabled();
    // Use the latest inventory after the asynchronous refresh.
    fireEvent.click(screen.getByRole('radio', { name: /^build-two\s+synthetic\s+Registered installation/ }));
    await waitFor(() => expect(screen.getByRole('radio', { name: /^build-two/ })).toBeChecked());
    expect(screen.getByRole('button', { name: /^Choose profile/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /^Adjust options/ })).toBeDisabled();
    fireEvent.click(screen.getByRole('radio', { name: /^build-one\s+synthetic\s+Registered installation/ }));
    expect(screen.getByRole('button', { name: /^Adjust options/ })).toBeDisabled();
    openOptions();
    expect(screen.getByRole('heading', { name: 'Adjust options' })).toBeVisible();
    expect(onApply).not.toHaveBeenCalled(); expect(onProfileCommit).not.toHaveBeenCalled();
  });
  it('does not steal focus from a control used before the stage focus frame', async () => {
    mount({ initialSection: undefined });
    fireEvent.click(screen.getByRole('button', { name: 'Continue to profile' }));
    const picker = document.querySelector<HTMLButtonElement>('.settings-profile-chip')!;
    picker.focus();
    await act(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    expect(picker).toHaveFocus();
  });
  it('places options by the group the engine declares, keeping the name of a group it does not know', async () => {
    const provider = 'custom.unfamiliar';
    const options = [
      schemaOption({ key: 'fresh-cache', flag: '--fresh-cache', target: 'launch', group: 'memory', kind: { type: 'integer' } }),
      schemaOption({ key: 'fresh-policy', flag: '--fresh-policy', target: 'launch', group: 'engine-specific', kind: { type: 'text' } }),
      schemaOption({ key: 'fresh-budget', flag: '--fresh-budget', target: 'launch', group: 'reasoning', kind: { type: 'integer' } }),
    ];
    vi.mocked(api.providerOptionSchema).mockResolvedValueOnce(effectiveSchema([], options));
    vi.spyOn(api, 'providerOptionIssues').mockResolvedValue([]);
    mount({ initialConfig: { ...cfg, active_provider: provider, active_runtime: 'specific-build' }, initialSection: 'reasoning' });
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Default system prompt' })).toBeVisible();
    expect(screen.getByText(/AioLM conversation instructions/)).toBeVisible();
    for (const flag of ['--fresh-cache', '--fresh-policy', '--fresh-budget']) expect(await screen.findByLabelText(new RegExp(`^${flag}`))).toBeVisible();
    expect(within(screen.getByRole('region', { name: 'Performance & memory' })).getByLabelText(/^--fresh-cache/)).toBeVisible();
    expect(within(screen.getByRole('region', { name: 'Reasoning' })).getByLabelText(/^--fresh-budget/)).toBeVisible();
    expect(within(screen.getByRole('region', { name: 'engine-specific' })).getByLabelText(/^--fresh-policy/)).toBeVisible();
  });
  it.each(['vllm', 'custom.unfamiliar'] as const)('gives %s the same first panel, topics, names and sliders', async provider => {
    vi.mocked(api.providerOptionSchema).mockResolvedValueOnce(effectiveSchema([], [
      schemaOption({ key: 'temperature', target: 'request', group: 'sampling', kind: { type: 'number', min: 0, max: Number.MAX_VALUE } }),
      schemaOption({ key: 'max_model_len', flag: '--max-model-len', target: 'launch', group: 'context', kind: { type: 'integer', min: 1, max: 2_147_483_647 } }),
    ]));
    vi.spyOn(api, 'providerOptionIssues').mockResolvedValue([]);
    mount({ initialConfig: { ...cfg, active_provider: provider, active_runtime: 'specific-build', provider_options: {} }, initialSection: 'tuning' });
    const generation = await screen.findByRole('region', { name: 'Generation' });
    expect(within(generation).getByRole('textbox', { name: 'temperature Temperature' })).toHaveValue('');
    const slider = within(generation).getByRole('slider', { name: 'Slider: temperature' });
    expect(slider).toHaveAttribute('max', '2');
    expect(slider).toHaveAttribute('aria-valuetext', 'Runtime default');
    fireEvent.change(slider, { target: { value: '0.7' } });
    expect(within(generation).getByRole('textbox', { name: 'temperature Temperature' })).toHaveValue('0.7');
    fireEvent.click(within(generation).getByRole('button', { name: 'Use runtime default: temperature' }));
    expect(within(generation).getByRole('textbox', { name: 'temperature Temperature' })).toHaveValue('');
    expect(within(screen.getByRole('region', { name: 'Performance & memory' })).getByRole('textbox', { name: '--max-model-len Context size' })).toBeVisible();
    const headings = Array.from(document.querySelectorAll('.model-settings-options-stack h4'), heading => heading.textContent);
    expect(headings.slice(0, 3)).toEqual(['Conversation instructions', 'Performance & memory', 'Generation']);
    expect(headings).toContain('Advanced');
  });
  it('opens external runtime setup at selection and keeps runtime management beside the selectors', async () => {
    mount({ initialConfig: { ...cfg, active_provider: 'custom.unfamiliar', active_runtime: 'specific-build' }, initialSection: 'setup', onManageRuntimes: vi.fn() });
    expect(screen.queryByRole('tab', { name: 'Runtime connection' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Choose runtime' })).toBeVisible();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    const context = document.querySelector<HTMLElement>('.model-settings-runtime-selection')!;
    expect(within(context).getByRole('button', { name: 'Manage runtimes' })).toBeVisible();
  });
  it('offers an external unknown model to launch validation without claiming compatibility', async () => {
    const provider = 'custom.unfamiliar';
    const candidate: api.GgufModel = { name: 'Unverified family model', path: 'models/unverified.gguf', size_mb: 1, is_vision: false,
      compatibility: [{ provider, status: 'unknown' as const, tasks: [], modalities: { text: false, image: false, audio: false, video: false },
        reasons: [], limitations: [], readiness: [], evidence: 'adapter-manifest' }] };
    vi.spyOn(api, 'providerCatalog').mockResolvedValue([{ id: provider, engine: 'Unfamiliar engine', server: 'openai-v1', options: [], availability: { supported: true, detail: '' } }]);
    vi.spyOn(api, 'providerRuntimes').mockResolvedValue([{ id: 'specific-build', provider, engine: 'Unfamiliar engine', server: 'openai-v1', accelerator: 'unverified', installation: 'external', location: 'synthetic', available: true, problems: [] }]);
    vi.spyOn(api, 'providerOptionIssues').mockResolvedValue([]);
    const onApply = vi.fn(async () => { throw new Error('This installed engine cannot load this model.'); });
    vi.mocked(api.listModels).mockResolvedValueOnce({ models: [candidate], truncated: false });
    const { onClose } = mount({ initialConfig: { ...cfg, active_model: '', active_provider: provider, active_runtime: 'specific-build' }, initialSection: 'model', onApply });
    const row = await screen.findByRole('button', { name: /Unverified family model/ });
    expect(api.modelLoadable(candidate, provider)).toBe(false);
    fireEvent.click(row);
    expect(screen.queryByRole('button', { name: 'Save profile & start' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Continue to options' }));
    const start = screen.getByRole('button', { name: 'Save profile & start' });
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    await waitFor(() => expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ active_provider: provider, active_runtime: 'specific-build', active_model: candidate.path }), 'start', expect.anything()));
    expect(await screen.findByText(/This installed engine cannot load this model/)).toBeVisible();
    expect(onClose).not.toHaveBeenCalled();
  });
  it('keeps the first save-as click available when a checked runtime option loses focus', async () => {
    const option = schemaOption({ key: 'fresh-label', flag: '--fresh-label', target: 'launch', group: 'advanced', kind: { type: 'text' } });
    vi.mocked(api.providerOptionSchema).mockResolvedValueOnce(effectiveSchema([], [option]));
    const check = vi.spyOn(api, 'providerOptionIssues').mockResolvedValue([]);
    const { onProfileCommit } = mount({ initialSection: 'advanced' });
    const field = await screen.findByLabelText(/^--fresh-label/);
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: 'quoted "label" ; & 공백' } });
    const saveAs = screen.getByRole('button', { name: 'Save as new' });
    await waitFor(() => expect(saveAs).toBeEnabled());
    expect(check).toHaveBeenLastCalledWith(expect.objectContaining({
      provider_options: match.objectContaining({ 'llama.cpp': match.objectContaining({ 'fresh-label': 'quoted "label" ; & 공백' }) }),
    }));
    const checksBeforeBlur = check.mock.calls.length;
    // A real pointer activation blurs the input between mouse down and click.
    fireEvent.mouseDown(saveAs);
    fireEvent.blur(field);
    fireEvent.mouseUp(saveAs);
    fireEvent.click(saveAs);
    expect(screen.getByLabelText('Profile name')).toBeVisible();
    expect(screen.queryByText('Checking runtime options…')).not.toBeInTheDocument();
    expect(check).toHaveBeenCalledTimes(checksBeforeBlur);
    fireEvent.change(screen.getByLabelText('Profile name'), { target: { value: 'Fresh runtime options' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create new profile' }));
    await waitFor(() => expect(onProfileCommit).toHaveBeenCalledOnce());
    expect(onProfileCommit).toHaveBeenCalledWith(expect.objectContaining({
      provider_options: match.objectContaining({ 'llama.cpp': match.objectContaining({ 'fresh-label': 'quoted "label" ; & 공백' }) }),
    }), expect.anything(), true);
  });
  it.each(['vllm', 'mlx-vlm'] as const)('keeps an unedited %s profile clean and blocks saving while its option check is pending', async provider => {
    let finish!: (issues: Awaited<ReturnType<typeof api.providerOptionIssues>>) => void;
    vi.spyOn(api, 'providerOptionIssues').mockReturnValue(new Promise(resolve => { finish = resolve; }));
    vi.spyOn(api, 'providerCatalog').mockResolvedValue([{ id: provider, engine: provider, server: 'synthetic', availability: { supported: true, detail: '' }, options: [] }]);
    vi.spyOn(api, 'providerRuntimeOptions').mockResolvedValue([]);
    vi.spyOn(api, 'providerRuntimes').mockResolvedValue([{ id: 'synthetic', provider, engine: provider, server: 'synthetic', accelerator: 'synthetic', installation: 'external', location: 'runtime', available: true, problems: [] }]);
    const { onClose, onProfileCommit, onApply } = mount({ initialConfig: { ...cfg, active_provider: provider, active_runtime: 'synthetic', provider_options: {} }, initialSection: 'sampling' });
    await waitFor(() => expect(api.providerOptionIssues).toHaveBeenCalled());
    expect(screen.getByText('Checking runtime options…')).toBeVisible();
    expect(screen.queryByText(/Correct invalid fields/)).not.toBeInTheDocument();
    expect(screen.queryByText(/unsaved changes/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Revert' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save profile' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save as new' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save profile & start' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.queryByText('Discard unsaved changes?')).not.toBeInTheDocument();
    expect(onProfileCommit).not.toHaveBeenCalled(); expect(onApply).not.toHaveBeenCalled();
    await act(async () => { finish([]); });
  });
  it('previews and selects a common profile locally from the single list before selecting a primary model', async () => {
    const initialConfig = { ...cfg, active_model: '', settings_profiles: undefined };
    const first = { ...captureProfile(initialConfig, 'Initial setup', 'global', ''), id: 'initial-setup' };
    const selected = { ...captureProfile({ ...initialConfig, temperature: 0.3 }, 'Selected setup', 'global', ''), id: 'selected-setup' };
    const library = { ...emptyProfileLibrary(), entries: [first, selected], default_profile_id: first.id, legacy_imported: true };
    const { onProfileCommit } = mount({ initialConfig: { ...initialConfig, settings_profiles: library }, initialSection: 'profiles' });
    expect(screen.queryByRole('combobox', { name: 'Settings profiles' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Selected setup' }));
    expect(onProfileCommit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Select this profile' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Selected setup · Selected' })).toBeVisible());
    expect(onProfileCommit).not.toHaveBeenCalled();
    openOptions();
    expect(numeric('temperature')).toHaveValue(0.3);
  });

  it('starts freshSelection on Choose runtime with no runtime selected and closes without a discard prompt when options were not edited', async () => {
    const custom = captureProfile({ ...cfg, temperature: 0.25 }, 'Custom', 'global', 'Custom prompt');
    const def = defaultSettingsProfile();
    const { onApply, onProfileCommit, onClose } = mount({
      freshSelection: true,
      initialSection: 'runtime',
      initialConfig: {
        ...cfg,
        active_backend: '',
        active_build: '',
        active_runtime: '',
        settings_profiles: { ...emptyProfileLibrary(), entries: [def, custom], default_profile_id: def.id },
      },
    });
    expect(screen.getByRole('heading', { name: 'Choose runtime' })).toBeVisible();
    const radio = await screen.findByRole('radio', { name: /^b123/ });
    expect(radio).not.toBeChecked();
    expect(screen.queryByRole('button', { name: 'Clear selection' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue to profile' })).toBeDisabled();

    fireEvent.click(radio);
    expect(radio).toBeChecked();
    expect(screen.queryByRole('button', { name: 'Clear selection' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue to profile' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Continue to profile' }));
    expect(screen.getByRole('heading', { name: 'Choose profile' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Default · Selected · Default profile' })).toBeVisible();
    expect(onProfileCommit).not.toHaveBeenCalled();
    expect(onApply).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog', { name: 'Discard unsaved changes?' })).not.toBeInTheDocument();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('offers GGUF language models as llama draft companions and excludes snapshot directories', async () => {
    vi.mocked(api.listModels).mockResolvedValueOnce({ models: [
      { name: 'language.gguf', path: 'models/language.gguf', size_mb: 1, is_vision: false },
      { name: 'Snapshot model', path: 'models/snapshot', size_mb: 1, is_vision: false },
      { name: 'mmproj.gguf', path: 'models/mmproj.gguf', size_mb: 1, is_vision: true },
    ], truncated: false });
    mount({ initialSection: 'adapters' });
    await waitFor(() => expect(api.listModels).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('combobox', { name: /^--spec-draft-model\b/ }));
    expect(screen.getByRole('option', { name: 'language.gguf' })).toBeVisible();
    expect(screen.queryByRole('option', { name: 'Snapshot model' })).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'mmproj.gguf' })).not.toBeInTheDocument();
  });

  it('edits each companion model once, retaining arbitrary Unicode paths in the saved profile', async () => {
    const { onProfileCommit } = mount({ initialSection: 'adapters' });
    const projector = screen.getByRole('combobox', { name: /^--mmproj\b/ });
    const draft = screen.getByRole('combobox', { name: /^--spec-draft-model\b/ });
    expect(screen.queryByRole('textbox', { name: /Draft model|projector/i })).not.toBeInTheDocument();
    expect(document.querySelector('input[id$="-spec-draft-model"]')).not.toBeInTheDocument();
    expect(document.querySelector('input[id$="-spec-draft-device"]')).not.toBeInTheDocument();
    fireEvent.change(projector, { target: { value: 'models/별도 폴더/projector.gguf' } });
    fireEvent.change(draft, { target: { value: 'models/별도 폴더/draft.gguf' } });
    expect(draft).toHaveValue('models/별도 폴더/draft.gguf');
    const save = screen.getByRole('button', { name: 'Save profile' });
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save); fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(onProfileCommit).toHaveBeenCalledWith(expect.objectContaining({
      mmproj: 'models/별도 폴더/projector.gguf', spec_draft_model: 'models/별도 폴더/draft.gguf',
    }), expect.anything(), true));
  });

  it('keeps one broad reset and one llama command importer while preserving field reset', async () => {
    mount({ initialSection: 'tuning' });
    expect(screen.getAllByRole('button', { name: 'Reset options to defaults' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Reset to runtime defaults' })).not.toBeInTheDocument();
    const fieldReset = document.querySelector<HTMLButtonElement>('[data-default-field="ctx_size"] button')!;
    expect(fieldReset).toBeEnabled();
    fireEvent.change(numeric('ctx_size'), { target: { value: '8192' } });
    fireEvent.click(fieldReset);
    expect(numeric('ctx_size')).toHaveValue(4096);
    expect(screen.queryByRole('button', { name: 'Import command' })).not.toBeInTheDocument();
    const paste = document.querySelector<HTMLTextAreaElement>('#model-settings-paste')!;
    expect(paste).toBeVisible();
    fireEvent.change(paste, { target: { value: 'llama-server --ctx-size 8192 --temp 0.4' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply pasted settings' }));
    expect(numeric('ctx_size')).toHaveValue(8192);
    expect(numeric('temperature')).toHaveValue(0.4);
  });

  it('keeps native Windows path prefixes when choosing a catalog companion while displaying a readable path', async () => {
    const path = String.raw`\\?\C:\Synthetic Models\한글 draft.gguf`;
    vi.mocked(api.listModels).mockResolvedValueOnce({ models: [{ name: 'Catalog draft', path, size_mb: 1, is_vision: false }], truncated: false });
    const { onProfileCommit } = mount({ initialSection: 'adapters' });
    await waitFor(() => expect(api.listModels).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('combobox', { name: /^--spec-draft-model\b/ }));
    const option = await screen.findByRole('option', { name: 'Catalog draft' });
    // Catalog files can share a name, so each choice also shows its readable path.
    expect(option).toHaveAccessibleDescription(String.raw`C:\Synthetic Models\한글 draft.gguf`);
    fireEvent.click(option);
    const input = screen.getByRole('combobox', { name: /^--spec-draft-model\b/ });
    expect(input).toHaveValue(String.raw`C:\Synthetic Models\한글 draft.gguf`);
    // A no-op edit must not replace the native access path with its display form.
    fireEvent.change(input, { target: { value: String.raw`C:\Synthetic Models\한글 draft.gguf` } });
    const save = screen.getByRole('button', { name: 'Save profile' });
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save); fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(onProfileCommit).toHaveBeenCalledWith(expect.objectContaining({ spec_draft_model: path }), expect.anything(), true));
  });

  it.each(['unsupported', 'readiness'] as const)('keeps a saved model visible and blocks launch for a newly selected runtime %s failure', async failure => {
    vi.spyOn(api, 'providerCatalog').mockResolvedValue([{ id: 'vllm', engine: 'vllm', server: 'vllm', availability: { supported: true, detail: '' }, options: [] }]);
    vi.spyOn(api, 'providerRuntimes').mockResolvedValue(['wide', 'narrow'].map(id => ({
      id, provider: 'vllm' as const, engine: 'vllm', server: 'vllm', accelerator: 'synthetic',
      installation: 'external', location: 'synthetic-runtime', available: true, problems: [],
    })));
    const scan: typeof api.listModels = async (_directory, _scan, selection) => ({ models: [{
      name: 'Saved snapshot', path: 'models/snapshot', size_mb: 1, is_vision: false,
      compatibility: [{ provider: 'vllm', status: selection?.runtime === 'narrow' && failure === 'unsupported' ? 'unsupported' : 'supported',
        tasks: ['generate'], modalities: { text: true, image: false, audio: false, video: false },
        limitations: [], readiness: selection?.runtime === 'narrow' && failure === 'readiness' ? [{ code: 'runtime_probe_required', detail: 'Selected runtime cannot load this snapshot.' }] : [], evidence: 'runtime-probe',
        reasons: selection?.runtime === 'narrow' && failure === 'unsupported' ? [{ code: 'architecture-not-registered', detail: 'Selected runtime cannot load this snapshot.' }] : [],
      }],
    }], truncated: false });
    vi.mocked(api.listModels).mockImplementationOnce(scan).mockImplementationOnce(scan);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let mounted!: ReturnType<typeof mount>;
      // Flush the runtime/schema responses, then drive the option editor's
      // real validation debounce without racing DOM queries against CI load.
      await act(async () => {
        mounted = mount({ initialConfig: { ...cfg, active_provider: 'vllm', active_runtime: 'wide', active_model: 'models/snapshot' } });
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(150); });
      fireEvent.click(screen.getByRole('button', { name: 'Continue to options' }));
      expect(screen.getByRole('button', { name: 'Save profile & start' })).toBeEnabled();
      fireEvent.click(screen.getByRole('button', { name: /^Choose runtime/ }));
      await act(async () => {
        fireEvent.click(screen.getByRole('radio', { name: /^narrow\s+synthetic\s+Registered installation/ }));
      });
      expect(screen.getByRole('button', { name: /^Adjust options/ })).toBeDisabled();
      openModel();
      await act(async () => { await vi.advanceTimersByTimeAsync(150); });
      expect(screen.getByText(/Selected runtime cannot load this snapshot/)).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Save profile & start' })).not.toBeInTheDocument();
      expect(screen.getByRole('textbox', { name: 'Model path' })).toHaveValue('models/snapshot');
      fireEvent.click(screen.getByRole('button', { name: 'Continue to options' }));
      expect(screen.getByRole('button', { name: 'Save profile & start' })).toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: 'Save profile & start' }));
      expect(mounted.onApply).not.toHaveBeenCalled();
    } finally { cleanup(); vi.useRealTimers(); }
  });

  it('restores unsaved system prompts independently when switching inference engines', async () => {
    vi.spyOn(api, 'providerCatalog').mockResolvedValue(['llama.cpp', 'vllm', 'mlx-vlm'].map(id => ({ id: id as api.ProviderId,
      engine: id, server: 'synthetic-server', availability: { supported: true, detail: '' }, options: [] })));
    vi.spyOn(api, 'providerOptionIssues').mockResolvedValue([]);
    vi.spyOn(api, 'providerRuntimes').mockResolvedValue([
      { id: 'b123-cpu', provider: 'llama.cpp', backend: 'cpu', build: 'b123', engine: 'llama.cpp', server: 'llama-server', accelerator: 'cpu', installation: 'managed', location: 'synthetic', available: true, problems: [] },
      { id: 'synthetic', provider: 'vllm', engine: 'vllm', server: 'synthetic', accelerator: 'synthetic', installation: 'external', location: 'synthetic', available: true, problems: [] },
    ]);
    mount({ initialSection: 'sampling' });
    fireEvent.change(screen.getByRole('textbox', { name: 'Default system prompt' }), { target: { value: 'Unsaved llama prompt' } });
    fireEvent.click(screen.getByRole('button', { name: /^Choose runtime/ }));
    fireEvent.click(screen.getByRole('radio', { name: /^vLLM/ }));
    await waitFor(() => expect(screen.getByRole('radio', { name: /^synthetic\s+synthetic\s+Registered installation/ })).toBeChecked());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Continue to profile' })).toBeEnabled());
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    openOptions();
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Default system prompt' })).toHaveValue(''));
    fireEvent.change(screen.getByRole('textbox', { name: 'Default system prompt' }), { target: { value: 'Unsaved vLLM prompt' } });
    fireEvent.click(screen.getByRole('button', { name: /^Choose runtime/ }));
    fireEvent.click(screen.getByRole('radio', { name: /^llama\.cpp/ }));
    openOptions();
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Default system prompt' })).toHaveValue('Unsaved llama prompt'));
    fireEvent.click(screen.getByRole('button', { name: /^Choose runtime/ }));
    fireEvent.click(screen.getByRole('radio', { name: /^vLLM/ }));
    openOptions();
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Default system prompt' })).toHaveValue('Unsaved vLLM prompt'));
  });

  it.each(['vllm', 'mlx-vlm'] as const)('reports only the selected %s runtime inputs for a multimodal snapshot', async provider => {
    vi.spyOn(api, 'providerCatalog').mockResolvedValue([{ id: provider, engine: provider, server: 'synthetic-server', availability: { supported: true, detail: '' }, options: [] }]);
    vi.spyOn(api, 'providerRuntimes').mockResolvedValue([{ id: 'synthetic-runtime', provider, engine: provider, server: 'synthetic-server', accelerator: 'synthetic', installation: 'external', location: 'synthetic-runtime', available: true, problems: [] }]);
    vi.mocked(api.listModels).mockResolvedValueOnce({ models: [{
      name: 'Multimodal snapshot', path: 'models/snapshot', size_mb: 1, is_vision: false,
      artifact: { name: 'Multimodal snapshot', path: 'models/snapshot', format: 'mlx', role: 'model', size_bytes: 1024, file_count: 2,
        architectures: ['SyntheticVisionModel'], modalities: { text: true, image: true, audio: true, video: true }, missing: [], incomplete: false, ownership: 'external', notes: [] },
      compatibility: [{ provider, status: 'partial', tasks: ['generate'], modalities: { text: true, image: true, audio: false, video: false },
        limitations: ['Native audio and video are unavailable.'], readiness: [], reasons: [], evidence: 'synthetic-runtime-probe' }],
    }], truncated: false });
    mount({ initialConfig: { ...cfg, active_provider: provider, active_runtime: 'synthetic-runtime', active_model: 'models/snapshot' } });
    await waitFor(() => expect(screen.getByText('Supported inputs: text, image')).toBeVisible());
    expect(document.querySelector('.model-settings-footer-bar')).not.toHaveTextContent(/audio|video/);
  });

  it('keeps the selected model summary compact and exposes all metadata without changing settings', async () => {
    vi.mocked(api.modelMetadata).mockResolvedValueOnce({ architecture: 'future-architecture', author: 'Synthetic Author',
      context_length: 32768, tags: ['reasoning', 'base_model:original/long-model-name', 'license:apache-2.0'] });
    const { onApply, onProfileCommit } = mount({ initialSection: 'tuning' });
    const summary = await screen.findByText(/All model information/);
    const disclosure = summary.closest('details')!;
    expect(disclosure).not.toHaveAttribute('open');
    expect(within(disclosure).getByText('original/long-model-name')).not.toBeVisible();
    fireEvent.click(summary);
    expect(within(disclosure).getByText('original/long-model-name')).toBeVisible();
    expect(within(disclosure).getByText('Synthetic Author')).toBeVisible();
    expect(within(disclosure).getByText('apache-2.0')).toBeVisible();
    expect(onApply).not.toHaveBeenCalled();
    expect(onProfileCommit).not.toHaveBeenCalled();
  });

  it('keeps the selected model when a pasted command names another file', () => {
    mount({ initialSection: 'advanced' });
    fireEvent.change(screen.getByLabelText('Apply a llama-server command'), {
      target: { value: '-m "\\\\?\\C:\\models\\pasted.gguf"' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Apply pasted settings' }));
    expect(screen.getByText(/the model selected in this app is kept/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Back to model' }));
    expect(screen.getByRole('textbox', { name: 'Model path' })).toHaveValue('models/a.gguf');
  });

  it('keeps the selected profile and stays on Adjust options when choosing a model with a different saved profile, then launches with it', async () => {
    const chosen = captureProfile({ ...cfg, ctx_size: 16384, temperature: 0.3 }, 'Chosen profile', 'global', 'Custom instructions');
    const other = captureProfile({ ...cfg, ctx_size: 8192, temperature: 0.9, mmproj: 'models/b-mmproj.gguf' }, 'Other model profile', 'global', 'Other prompt');
    const initialConfig: api.AppConfig = {
      ...cfg,
      settings_profiles: {
        ...emptyProfileLibrary(),
        entries: [defaultSettingsProfile(), chosen, other],
        applied: {
          [profileTargetKey(cfg.active_model)]: materializeProfileApplication(cfg, 'Other prompt', other),
          [profileTargetKey('models/b.gguf')]: materializeProfileApplication({ ...cfg, active_model: 'models/b.gguf', ctx_size: 8192, temperature: 0.9, mmproj: 'models/b-mmproj.gguf' }, 'Other prompt', other),
        },
      },
    };
    const { onApply } = mount({ initialSection: undefined, initialConfig });
    fireEvent.click(screen.getByRole('button', { name: 'Continue to profile' }));
    fireEvent.click(screen.getByRole('button', { name: 'Chosen profile' }));
    fireEvent.click(within(screen.getByRole('region', { name: 'Preview' })).getByRole('button', { name: 'Select this profile' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Preview' })).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Continue to model' }));
    expect(screen.getByRole('heading', { name: 'Choose model' })).toBeVisible();

    fireEvent.click(await screen.findByRole('button', { name: /^b\.gguf/ }));
    expect(screen.getByRole('heading', { name: 'Choose model' })).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'Choose profile' })).not.toBeInTheDocument();
    expect(within(document.querySelector<HTMLElement>('.settings-profile-banner')!).getByRole('heading', { name: /^Chosen profile/ })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Continue to options' }));
    expect(screen.getByRole('heading', { name: 'Adjust options' })).toBeVisible();
    expect(numeric('ctx_size')).toHaveValue(16384);
    expect(numeric('temperature')).toHaveValue(0.3);
    expect(screen.getByRole('textbox', { name: 'Default system prompt' })).toHaveValue('Custom instructions');
    expect(screen.getByRole('combobox', { name: /^--mmproj\b/ })).toHaveValue('models/b-mmproj.gguf');

    const start = screen.getByRole('button', { name: 'Save profile & start' });
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    const confirm = screen.getByRole('dialog', { name: 'Save these changes to “Chosen profile” and start?' });
    fireEvent.click(within(confirm).getByRole('button', { name: 'Save & start' }));
    await waitFor(() => expect(onApply).toHaveBeenCalledWith(
      expect.objectContaining({ active_model: 'models/b.gguf', ctx_size: 16384, temperature: 0.3, mmproj: 'models/b-mmproj.gguf' }),
      'start',
      expect.objectContaining({ application: match.objectContaining({ profile_id: chosen.id, system_prompt: 'Custom instructions' }) }),
    ));
  });

  it('launches straight away with the selected profile when choosing a model without companion changes', async () => {
    const chosen = captureProfile({ ...cfg, ctx_size: 16384 }, 'Chosen profile', 'global', 'Custom instructions');
    const other = captureProfile({ ...cfg, ctx_size: 8192 }, 'Other model profile', 'global', 'Other prompt');
    const initialConfig: api.AppConfig = {
      ...cfg,
      settings_profiles: {
        ...emptyProfileLibrary(),
        entries: [defaultSettingsProfile(), chosen, other],
        applied: {
          [profileTargetKey(cfg.active_model)]: materializeProfileApplication(cfg, 'Other prompt', other),
          [profileTargetKey('models/b.gguf')]: materializeProfileApplication({ ...cfg, active_model: 'models/b.gguf', ctx_size: 8192 }, 'Other prompt', other),
        },
      },
    };
    const { onApply } = mount({ initialSection: undefined, initialConfig });
    fireEvent.click(screen.getByRole('button', { name: 'Continue to profile' }));
    fireEvent.click(screen.getByRole('button', { name: 'Chosen profile' }));
    fireEvent.click(within(screen.getByRole('region', { name: 'Preview' })).getByRole('button', { name: 'Select this profile' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Preview' })).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Continue to model' }));

    fireEvent.click(await screen.findByRole('button', { name: /^b\.gguf/ }));
    expect(screen.getByRole('heading', { name: 'Choose model' })).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'Chosen profile · Editing' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save profile & start' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Continue to options' }));
    const start = screen.getByRole('button', { name: 'Save profile & start' });
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    expect(screen.queryByRole('dialog', { name: /^Save these changes/ })).not.toBeInTheDocument();
    await waitFor(() => expect(onApply).toHaveBeenCalledWith(
      expect.objectContaining({ active_model: 'models/b.gguf', ctx_size: 16384 }),
      'start',
      expect.objectContaining({ application: match.objectContaining({ profile_id: chosen.id }) }),
    ));
  });

  it('preserves profile companions on first model selection and clears departing model companions when switching to an unseen model', async () => {
    const profileWithMmproj = captureProfile({ ...cfg, mmproj: 'models/profile-mmproj.gguf' }, 'Vision profile', 'global', '');
    const firstModelConfig: api.AppConfig = {
      ...cfg,
      active_model: '',
      mmproj: 'models/profile-mmproj.gguf',
      settings_profiles: {
        ...emptyProfileLibrary(),
        entries: [defaultSettingsProfile(), profileWithMmproj],
        applied: {
          [profileTargetKey('')]: materializeProfileApplication({ ...cfg, active_model: '', mmproj: 'models/profile-mmproj.gguf' }, '', profileWithMmproj),
        },
      },
    };
    mount({ initialSection: undefined, initialConfig: firstModelConfig });
    fireEvent.click(screen.getByRole('button', { name: 'Continue to profile' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue to model' }));
    fireEvent.click(await screen.findByRole('button', { name: /^b\.gguf/ }));
    expect(screen.getByRole('heading', { name: 'Choose model' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Vision profile' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Adjust options' }));
    expect(screen.getByRole('combobox', { name: /^--mmproj\b/ })).toHaveValue('models/profile-mmproj.gguf');
    cleanup();

    const switchingConfig: api.AppConfig = {
      ...cfg,
      active_model: 'models/a.gguf',
      mmproj: 'models/a-mmproj.gguf',
      settings_profiles: {
        ...emptyProfileLibrary(),
        entries: [defaultSettingsProfile(), profileWithMmproj],
        applied: {
          [profileTargetKey('models/a.gguf')]: materializeProfileApplication({ ...cfg, active_model: 'models/a.gguf', mmproj: 'models/a-mmproj.gguf' }, '', profileWithMmproj),
        },
      },
    };
    mount({ initialSection: undefined, initialConfig: switchingConfig });
    fireEvent.click(screen.getByRole('button', { name: 'Continue to profile' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue to model' }));
    fireEvent.click(await screen.findByRole('button', { name: /^b\.gguf/ }));
    expect(screen.getByRole('heading', { name: 'Choose model' })).toBeVisible();
    expect(within(document.querySelector<HTMLElement>('.settings-profile-banner')!).getByRole('heading', { name: /^Vision profile/ })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Adjust options' }));
    expect(screen.getByRole('combobox', { name: /^--mmproj\b/ })).toHaveValue('');
  });

  it('keeps a newly created profile selected and stays on Adjust options after selecting a model', async () => {
    const other = captureProfile({ ...cfg, ctx_size: 8192 }, 'Other model profile', 'global', '');
    const initialConfig: api.AppConfig = {
      ...cfg,
      settings_profiles: {
        ...emptyProfileLibrary(),
        entries: [defaultSettingsProfile(), other],
        applied: {
          [profileTargetKey('models/b.gguf')]: materializeProfileApplication({ ...cfg, active_model: 'models/b.gguf', ctx_size: 8192 }, '', other),
        },
      },
    };
    mount({ initialSection: undefined, initialConfig });
    fireEvent.click(screen.getByRole('button', { name: 'Continue to profile' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save as new' }));
    fireEvent.change(screen.getByLabelText('Profile name'), { target: { value: 'Fresh profile' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Create new profile' })); });
    await waitFor(() => expect(screen.queryByLabelText('Profile name')).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Continue to model' }));
    expect(screen.getByRole('heading', { name: 'Choose model' })).toBeVisible();

    fireEvent.click(await screen.findByRole('button', { name: /^b\.gguf/ }));
    expect(screen.getByRole('heading', { name: 'Choose model' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Fresh profile' })).toBeVisible();
  });

  it('clears stale invalid field errors when choosing a model after an invalid option entry', async () => {
    mount({ initialSection: 'tuning' });
    await waitFor(() => expect(api.rtList).toHaveBeenCalled());

    fireEvent.change(numeric('ctx_size'), { target: { value: '8192' } });
    fireEvent.blur(numeric('ctx_size'));
    fireEvent.change(numeric('ctx_size'), { target: { value: '-5' } });

    const save = screen.getByRole('button', { name: 'Save profile' });
    const start = screen.getByRole('button', { name: 'Save profile & start' });
    expect(save).toBeDisabled();
    expect(start).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Back to model' }));
    expect(screen.queryByRole('button', { name: 'Save profile & start' })).not.toBeInTheDocument();
    const nextModel = await screen.findByRole('button', { name: /^b\.gguf/ });
    fireEvent.click(nextModel);

    await waitFor(() => expect(nextModel).toHaveAttribute('aria-pressed', 'true'));
    expect(save).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Save profile & start' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Continue to options' }));
    expect(screen.getByRole('button', { name: 'Save profile & start' })).toBeEnabled();
    expect(numeric('ctx_size')).toHaveValue(8192);
  });

  it('keeps the publisher badge visible when selecting a model on llama.cpp or another provider', async () => {
    vi.spyOn(api, 'providerCatalog').mockResolvedValue([
      { id: 'llama.cpp', engine: 'llama.cpp', server: 'llama-server', availability: { supported: true, detail: '' }, options: [] },
      { id: 'vllm', engine: 'vLLM', server: 'openai-v1', availability: { supported: true, detail: '' }, options: [] },
    ]);
    vi.spyOn(api, 'providerRuntimes').mockResolvedValue([
      { id: 'vllm-rt', provider: 'vllm', engine: 'vLLM', server: 'openai-v1', accelerator: 'cuda', installation: 'external', location: 'runtime', available: true, problems: [] },
    ]);
    vi.spyOn(api, 'providerOptionSchema').mockResolvedValue(effectiveSchema([]));
    vi.spyOn(api, 'providerRuntimeOptions').mockResolvedValue([]);
    vi.spyOn(api, 'providerOptionIssues').mockResolvedValue([]);
    vi.mocked(api.listModels).mockResolvedValue({
      models: [
        {
          name: 'a.gguf',
          path: 'C:\\models\\a.gguf',
          size_mb: 3000,
          is_vision: false,
          artifact: {
            name: 'a.gguf', path: 'C:\\models\\a.gguf', format: 'gguf', role: 'model', size_bytes: 3000,
            file_count: 1, modalities: { text: true, image: false, audio: false, video: false },
            incomplete: false, missing: [], architectures: [], ownership: 'app', notes: [],
            repository: 'community-a/model-a',
          },
          compatibility: [{ provider: 'vllm', status: 'supported', tasks: ['generate'], modalities: { text: true, image: false, audio: false, video: false }, limitations: [], readiness: [], evidence: 'runtime-probe', reasons: [] }],
        },
        {
          name: 'b.gguf',
          path: 'C:\\models\\b.gguf',
          size_mb: 1500,
          is_vision: false,
          artifact: {
            name: 'b.gguf', path: 'C:\\models\\b.gguf', format: 'gguf', role: 'model', size_bytes: 1500,
            file_count: 1, modalities: { text: true, image: false, audio: false, video: false },
            incomplete: false, missing: [], architectures: [], ownership: 'app', notes: [],
            repository: 'community-b/model-b',
          },
          compatibility: [{ provider: 'vllm', status: 'supported', tasks: ['generate'], modalities: { text: true, image: false, audio: false, video: false }, limitations: [], readiness: [], evidence: 'runtime-probe', reasons: [] }],
        },
      ],
      truncated: false,
    });
    vi.mocked(api.modelMetadata).mockImplementation(async (path: string) => (
      path.toLowerCase().includes('b.gguf')
        ? { download_repository: 'MetadataB/model-b', architecture: 'qwen3' }
        : { download_repository: 'MetadataA/model-a', architecture: 'llama' }
    ));

    mount({
      initialSection: 'model',
      initialConfig: { ...cfg, active_provider: 'vllm', active_runtime: 'vllm-rt', active_model: 'C:/models/a.gguf' },
    }, 'ko');

    const pickerList = document.querySelector<HTMLElement>('.model-settings-models')!;
    const rowA = await within(pickerList).findByRole('button', { name: /a\.gguf/ });
    const rowB = within(pickerList).getByRole('button', { name: /b\.gguf/ });
    expect(within(rowA).getByText('배포자')).toBeVisible();
    await waitFor(() => expect(within(rowA).getByText('community-a')).toBeVisible());
    expect(within(rowB).getByText('배포자')).toBeVisible();
    expect(within(rowB).getByText('community-b')).toBeVisible();

    fireEvent.click(rowB);
    await waitFor(() => expect(rowB).toHaveAttribute('aria-pressed', 'true'));
    expect(within(rowB).getByText('배포자')).toBeVisible();
    expect(within(rowB).getByText('community-b')).toBeVisible();
    expect(within(rowA).getByText('배포자')).toBeVisible();
    expect(within(rowA).getByText('community-a')).toBeVisible();
    const next = screen.getByRole('button', { name: settingsFlowCopy.ko.nextOptions });
    await waitFor(() => expect(next).toBeEnabled());
    fireEvent.click(next);
    await waitFor(() => expect(document.querySelector('.model-settings-context .model-publishers')).toBeInTheDocument());
    const headerPublishers = document.querySelector<HTMLElement>('.model-settings-context .model-publishers')!;
    expect(within(headerPublishers).getByText('배포자')).toBeVisible();
    expect(within(headerPublishers).getByText('community-b')).toBeVisible();
  });

  it('keeps metadata-derived publisher badge visible across selection on non-llama.cpp providers without artifact repository', async () => {
    vi.spyOn(api, 'providerCatalog').mockResolvedValue([
      { id: 'vllm', engine: 'vLLM', server: 'openai-v1', availability: { supported: true, detail: '' }, options: [] },
    ]);
    vi.spyOn(api, 'providerRuntimes').mockResolvedValue([
      { id: 'vllm-rt', provider: 'vllm', engine: 'vLLM', server: 'openai-v1', accelerator: 'cuda', installation: 'external', location: 'runtime', available: true, problems: [] },
    ]);
    vi.spyOn(api, 'providerOptionSchema').mockResolvedValue(effectiveSchema([]));
    vi.spyOn(api, 'providerRuntimeOptions').mockResolvedValue([]);
    vi.spyOn(api, 'providerOptionIssues').mockResolvedValue([]);
    vi.mocked(api.listModels).mockResolvedValue({
      models: [
        {
          name: 'a.gguf', path: 'models/a.gguf', size_mb: 3000, is_vision: false,
          compatibility: [{ provider: 'vllm', status: 'supported', tasks: ['generate'], modalities: { text: true, image: false, audio: false, video: false }, limitations: [], readiness: [], evidence: 'runtime-probe', reasons: [] }],
        },
        {
          name: 'b.gguf', path: 'models/b.gguf', size_mb: 1500, is_vision: false,
          compatibility: [{ provider: 'vllm', status: 'supported', tasks: ['generate'], modalities: { text: true, image: false, audio: false, video: false }, limitations: [], readiness: [], evidence: 'runtime-probe', reasons: [] }],
        },
      ],
      truncated: false,
    });
    vi.mocked(api.modelMetadata).mockImplementation(async (path: string) => (
      path.includes('b.gguf') ? { download_repository: 'PublisherB/model-b', architecture: 'qwen3' } : { download_repository: 'PublisherA/model-a', architecture: 'llama' }
    ));

    mount({
      initialSection: 'model',
      initialConfig: { ...cfg, active_provider: 'vllm', active_runtime: 'vllm-rt', active_model: 'models/a.gguf' },
    }, 'ko');

    const pickerList = document.querySelector<HTMLElement>('.model-settings-models')!;
    const rowB = await within(pickerList).findByRole('button', { name: /b\.gguf/ });
    fireEvent.click(rowB);
    await waitFor(() => expect(rowB).toHaveAttribute('aria-pressed', 'true'));
    await waitFor(() => expect(within(rowB).getByText('PublisherB')).toBeVisible());
    expect(within(rowB).getByText('배포자')).toBeVisible();
    const next = screen.getByRole('button', { name: settingsFlowCopy.ko.nextOptions });
    await waitFor(() => expect(next).toBeEnabled());
    fireEvent.click(next);
    await waitFor(() => expect(document.querySelector('.model-settings-context .model-publishers')).toBeInTheDocument());
    const headerPublishers = document.querySelector<HTMLElement>('.model-settings-context .model-publishers')!;
    expect(within(headerPublishers).getByText('배포자')).toBeVisible();
    expect(within(headerPublishers).getByText('PublisherB')).toBeVisible();
  });
});
