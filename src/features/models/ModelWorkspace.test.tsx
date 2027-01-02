import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/shared/i18n/i18n';
import { createTestStore } from '@/testing/appStore';
import * as api from '@/shared/api/index';
import { useModelSettings, type ModelSettingsContext } from '@/shared/state/modelSettingsContext';
import { rememberExecution, MODEL_EXECUTION_KEY } from '@/shared/state/modelExecutionState';
import ModelWorkspace from './ModelWorkspace';
import { notifySessionStatusChanged } from '@/shared/runtime/sessionUtils';
import { findModelRow, rowCommand } from '@/testing/modelRow';

const match: { objectContaining: (value: Record<string, unknown>) => unknown } = expect;

vi.mock('@/shared/state/modelSettingsContext', async (importOriginal) => ({ ...await importOriginal<typeof import('@/shared/state/modelSettingsContext')>(), useModelSettings: vi.fn(() => null) }));
vi.mock('@/shared/api/index', async importOriginal => ({
  ...await importOriginal<typeof import('@/shared/api/index')>(),
  listModels: vi.fn(),
  cancelModelScan: vi.fn(async () => undefined),
  sessionSummaryList: vi.fn(),
  sessionList: vi.fn(),
  isNativeRuntimeAvailable: vi.fn(() => false),
}));
const models: api.GgufModel[] = [
  { name: 'a.gguf', path: 'a.gguf', size_mb: 3000, is_vision: false },
  { name: 'b.gguf', path: 'b.gguf', size_mb: 1500, is_vision: false },
  { name: 'missing.gguf', path: 'missing.gguf', size_mb: 1500, is_vision: false, shards: { missing: [2], files: ['missing.gguf'], total: 2 } },
];
const settings: ModelSettingsContext = { open: vi.fn(), suspended: false, resume: vi.fn(), getRequestConfig: (_id, cfg) => cfg, getRequestProfile: () => null };
function mount(base = createTestStore({ active_model: 'a.gguf' }), showSessions = false, onOpenLoadedSettings?: (path: string) => boolean) {
  render(<I18nProvider initialLocale="en"><ModelWorkspace store={base} onSelectModel={vi.fn()} onOpenLoadedSettings={onOpenLoadedSettings} active showSessions={showSessions} section={{ id: 'setup', revision: 0 }} onNavigate={vi.fn()} /></I18nProvider>);
  return base;
}
const findModelButton = (name: string) => within(document.querySelector<HTMLElement>('.model-workspace-library')!).findByRole('button', { name: 'Load: ' + name });

describe('model management and settings', () => {
  beforeEach(() => {
    localStorage.clear(); vi.clearAllMocks(); Element.prototype.scrollIntoView = vi.fn();
    vi.mocked(useModelSettings).mockReturnValue(settings);
    vi.mocked(api.listModels).mockResolvedValue({ models, truncated: false });
    vi.mocked(api.sessionSummaryList).mockResolvedValue([]);
    vi.mocked(api.sessionList).mockResolvedValue([]);
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(false);
  });
  it('treats all unloaded models equally even when a previous model remains saved', async () => {
    mount();
    const first = await findModelButton('a.gguf');
    const second = await findModelButton('b.gguf');
    expect(first).not.toHaveAttribute('aria-current');
    expect(first.closest('[role="listitem"]')).toHaveAttribute('class', second.closest('[role="listitem"]')!.className);
    expect(screen.queryByText('Loaded')).not.toBeInTheDocument();
    expect(screen.queryByText('Active')).not.toBeInTheDocument();
  });
  it('opens the settings of the session that has the model, and a new launch for any other', async () => {
    const onOpenLoadedSettings = vi.fn((path: string) => path === 'a.gguf');
    mount(undefined, false, onOpenLoadedSettings);
    fireEvent.click(await findModelButton('a.gguf'));
    expect(onOpenLoadedSettings).toHaveBeenCalledWith('a.gguf');
    expect(settings.open).not.toHaveBeenCalled();
    fireEvent.click(await findModelButton('b.gguf'));
    await waitFor(() => expect(settings.open).toHaveBeenCalledOnce());
  });
  it('marks models loaded by named sessions and clears the mark after unloading', async () => {
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    const live: api.SessionStatus = { id: 'work', name: 'Work', state: 'running', model: 'b.gguf' };
    vi.mocked(api.sessionList).mockResolvedValue([live]);
    mount();
    const first = await findModelRow('a.gguf');
    const second = await findModelRow('b.gguf');
    expect(within(first).queryByText('Loaded')).not.toBeInTheDocument();
    expect(await within(second).findByText('Loaded')).toBeVisible();
    expect(rowCommand('b.gguf', 'Delete')).toHaveAttribute('aria-disabled', 'true');
    vi.mocked(api.sessionList).mockResolvedValue([{ ...live, state: 'stopped' }]);
    act(() => notifySessionStatusChanged());
    await waitFor(() => expect(within(second).queryByText('Loaded')).not.toBeInTheDocument());
    expect(rowCommand('b.gguf', 'Delete')).not.toHaveAttribute('aria-disabled');
    expect(second).toHaveAttribute('class', first.className);
  });
  it('marks the actual loaded artifact when a named session serves an alias and its saved model changed', async () => {
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(api.sessionList).mockResolvedValue([{ id: 'work', name: 'Work', state: 'running', model: 'served-alias', execution: { active_model: 'b.gguf' } }]);
    mount();
    const second = await findModelRow('b.gguf');
    expect(await within(second).findByText('Loaded')).toBeVisible();
    expect(rowCommand('b.gguf', 'Delete')).toHaveAttribute('aria-disabled', 'true');
  });
  it.each(['starting', 'stopping', 'stopped'] as const)('distinguishes a %s default model from a running model without exposing a busy file to deletion', async state => {
    const base = createTestStore({ active_model: 'b.gguf' }); base.status = { state, model: 'a.gguf' };
    mount(base);
    await findModelRow('a.gguf');
    expect(screen.queryByText('Loaded')).not.toBeInTheDocument();
    const remove = rowCommand('a.gguf', 'Delete');
    if (state === 'stopped') expect(remove).not.toHaveAttribute('aria-disabled');
    else expect(remove).toHaveAttribute('aria-disabled', 'true');
  });
  it('opens a model chosen beside a running model as a new session draft', async () => {
    const base = createTestStore({ active_model: 'a.gguf' }); base.status = { state: 'running', model: 'a.gguf' };
    mount(base);
    const stored = vi.spyOn(Storage.prototype, 'setItem');
    fireEvent.click(await findModelButton('b.gguf'));
    const request = vi.mocked(settings.open).mock.calls[0]![0];
    expect(request.target).toEqual({ kind: 'session', sessionId: request.definition?.id });
    expect(request.definition?.models.primary_model).toBe('b.gguf');
    expect(base.cfg?.active_model).toBe('a.gguf');
    expect(base.start).not.toHaveBeenCalled(); expect(base.stop).not.toHaveBeenCalled(); expect(base.updateConfig).not.toHaveBeenCalled();
    expect(stored).not.toHaveBeenCalled(); stored.mockRestore();
  });
  it('preserves the selected external runtime when a local candidate needs a model probe', async () => {
    const base = createTestStore({ active_provider: 'custom.example', active_runtime: 'selected-build', active_model: '' });
    mount(base);
    fireEvent.click(await findModelButton('b.gguf'));
    expect(settings.open).toHaveBeenCalledWith(match.objectContaining({ config: match.objectContaining({ active_provider: 'custom.example', active_runtime: 'selected-build', active_model: 'b.gguf' }) }));
    expect(base.updateConfig).not.toHaveBeenCalled();
  });
  it('previews remembered settings without altering model memory', async () => {
    const base = createTestStore({ active_model: 'a.gguf', ctx_size: 4096 });
    rememberExecution({ ...base.cfg!, active_model: 'b.gguf', ctx_size: 8192, temperature: 0.25 });
    const saved = localStorage.getItem(MODEL_EXECUTION_KEY);
    mount(base);
    fireEvent.click(await findModelButton('b.gguf'));
    expect(settings.open).toHaveBeenCalledWith(match.objectContaining({ config: match.objectContaining({ active_model: 'b.gguf', ctx_size: 8192, temperature: 0.25 }) }));
    expect(localStorage.getItem(MODEL_EXECUTION_KEY)).toBe(saved);
    expect(base.cfg?.ctx_size).toBe(4096);
  });
  it('preserves the first shard path while displaying a grouped model name', async () => {
    const name = 'Example-00001-of-00003.gguf', path = 'models/' + name;
    let finish!: (result: api.ModelScanResult) => void;
    vi.mocked(api.listModels).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const base = mount(createTestStore({ active_model: path }));
    await waitFor(() => expect(finish).toBeDefined());
    await act(async () => finish({ models: [{ name: 'Example.gguf', path, size_mb: 3000, is_vision: false, shards: { files: [path, 'models/Example-00002-of-00003.gguf', 'models/Example-00003-of-00003.gguf'], total: 3, missing: [] } }], truncated: false }));
    const selected = await findModelButton('Example.gguf');
    const nameLabel = selected.closest('[role="listitem"]')!.querySelector('.models-model-name');
    expect(nameLabel).toHaveAttribute('title', path);
    fireEvent.click(selected);
    expect(settings.open).toHaveBeenCalledWith(match.objectContaining({ config: match.objectContaining({ active_model: path }) }));
    expect(base.cfg?.active_model).toBe(path);
  });
  it('keeps missing-shard models unavailable for configuration', async () => {
    mount();
    const button = await findModelButton('missing.gguf');
    expect(button).toBeDisabled(); fireEvent.click(button);
    expect(settings.open).not.toHaveBeenCalled();
  });
  it('opens settings from the model list without a duplicate setup panel', async () => {
    mount();
    fireEvent.click(await findModelButton('a.gguf'));
    expect(settings.open).toHaveBeenCalledWith(match.objectContaining({ target: { kind: 'default' }, config: match.objectContaining({ active_model: 'a.gguf' }) }));
    expect(screen.queryByRole('spinbutton', { name: /Context size/ })).not.toBeInTheDocument();
  });
  it('lists a running named session outside the scanned folder with its own controls in saved sessions', async () => {
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(api.sessionList).mockResolvedValue([{ id: 'work', name: 'Work', state: 'running', model: '/synthetic/elsewhere/outside.gguf' }]);
    mount(createTestStore({ active_model: '' }), true);
    const row = within(within(await screen.findByRole('group', { name: 'Saved sessions' })).getByRole('article', { name: 'Work' }));
    expect(row.getByText('outside.gguf')).toBeInTheDocument();
    expect(row.getByRole('button', { name: 'Stop session' })).toBeEnabled();
    // The library itself still lists only the scanned folder.
    await within(document.querySelector<HTMLElement>('[data-testid="models-list"]')!).findByText('a.gguf');
    expect(within(document.querySelector<HTMLElement>('[data-testid="models-list"]')!).queryByText('outside.gguf')).not.toBeInTheDocument();
  });
  it('reads session status for loaded controls and library marks only while the page is shown', async () => {
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    const base = createTestStore({ active_model: 'a.gguf' });
    const page = (active: boolean) => <I18nProvider initialLocale="en"><ModelWorkspace store={base} onSelectModel={vi.fn()} active={active} section={{ id: 'setup', revision: 0 }} onNavigate={vi.fn()} /></I18nProvider>;
    const view = render(page(true));
    await waitFor(() => expect(api.sessionList).toHaveBeenCalledOnce());
    vi.mocked(api.sessionList).mockResolvedValue([{ id: 'work', name: 'Work', state: 'running', model: 'b.gguf' }]);
    act(() => notifySessionStatusChanged());
    await waitFor(() => expect(api.sessionList).toHaveBeenCalledTimes(2));
    expect(await within(await findModelRow('b.gguf')).findByText('Loaded')).toBeVisible();
    view.rerender(page(false));
    act(() => notifySessionStatusChanged());
    await act(async () => {});
    expect(api.sessionList).toHaveBeenCalledTimes(2);
  });
  it('attaches a supporting projector file to a loaded default model through the editor instead of waiting for an unload', async () => {
    const projector: api.GgufModel = { name: 'mmproj-vision.gguf', path: 'models/mmproj-vision.gguf', size_mb: 800, is_vision: true };
    vi.mocked(api.listModels).mockResolvedValue({ models: [...models, projector], truncated: false });
    const base = createTestStore({ active_model: 'a.gguf' }); base.status = { state: 'running', model: 'a.gguf' };
    mount(base);
    await findModelRow('a.gguf');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show supporting model files' }));
    const row = within((await screen.findByText('mmproj-vision.gguf')).closest<HTMLElement>('[role="listitem"]')!);
    expect(row.queryByRole('button', { name: 'Load: mmproj-vision.gguf' })).not.toBeInTheDocument();
    const use = row.getByRole('button', { name: 'Use as projector: mmproj-vision.gguf' });
    expect(use).toBeEnabled();
    fireEvent.click(use);
    expect(settings.open).toHaveBeenCalledWith({ target: { kind: 'default' }, config: match.objectContaining({ active_model: 'a.gguf', mmproj: 'models/mmproj-vision.gguf' }), section: 'adapters' });
    expect(base.updateConfig).not.toHaveBeenCalled(); expect(base.stop).not.toHaveBeenCalled();
  });
  it('allows choosing a library model when no model is configured', async () => {
    mount(createTestStore({ active_model: '' }));
    fireEvent.click(await findModelButton('b.gguf'));
    expect(settings.open).toHaveBeenCalledWith(match.objectContaining({ target: { kind: 'default' }, config: match.objectContaining({ active_model: 'b.gguf' }) }));
  });
});
