import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider, type Locale } from '@/shared/i18n/i18n';
import SettingsProfileControl, { type ProfileViewItem, type SettingsProfileControlProps } from './SettingsProfileControl';
import * as api from '@/shared/api';
import { parseRuntimeHelp } from '@/shared/config/server-options/serverOptions';
import { testConfig } from '@/testing/appStore';
import { defined } from '@/testing/assertDefined';
import { effectiveSchema, schemaOption } from '@/testing/effectiveSchema';

vi.mock('@/shared/api', async original => ({ ...await original<typeof api>(), rtProbe: vi.fn() }));

const items: ProfileViewItem[] = [
  { id: 'balanced', name: 'Balanced', scope: 'preset', settings: { temperature: 0.7, ctx_size: 4096 }, description: 'Balanced output.' },
  { id: 'creative', name: 'Creative', scope: 'global', settings: { temperature: 0.9 }, system_prompt: 'Write freely.' },
  { id: 'precise', name: 'Precise', scope: 'global', settings: { temperature: 0.2 }, system_prompt: 'Be concise.' },
  { id: 'everyday', name: 'Everyday', scope: 'global', settings: { temperature: 0.7 }, deletable: false, deletionReason: 'default' },
];
const resolved = () => vi.fn().mockResolvedValue(undefined);
function mount(overrides: Partial<SettingsProfileControlProps> = {}, locale: Locale = 'en') {
  const props: SettingsProfileControlProps = {
    items, activeId: 'precise', basedOnId: null, defaultProfileId: 'everyday', modelPath: 'models/example.gguf', state: 'named', disabled: false, full: true,
    currentSettings: { temperature: 0.2 }, currentPrompt: 'Be concise.', defaults: { temperature: 0.8, runtime_defaults: ['temperature'] },
    onApply: resolved(), onSaveAs: resolved(), onRename: resolved(), onDelete: resolved(), onSetDefault: resolved(), onRevert: resolved(), onReset: vi.fn(() => true), ...overrides,
  };
  const view = render(<I18nProvider initialLocale={locale}><SettingsProfileControl {...props} /></I18nProvider>);
  return { ...props, ...view, rerenderControl: (patch: Partial<SettingsProfileControlProps>) => view.rerender(<I18nProvider initialLocale={locale}><SettingsProfileControl {...props} {...patch} /></I18nProvider>) };
}
function preview(name: string) { fireEvent.click(screen.getByRole('button', { name })); }
function openCreate() {
  fireEvent.click(screen.getByRole('button', { name: 'Save as new' }));
  expect(screen.queryByRole('combobox', { name: 'Scope' })).not.toBeInTheDocument();
}

describe('settings profile workspace', () => {
  it('offers draft editing actions in the profile selection detail without duplicating the picker', () => {
    const props = mount({ selectionOnly: true, state: 'working', saveAction: <button type="button">Save selected profile</button> });
    expect(screen.queryByRole('combobox', { name: 'Settings profiles' })).not.toBeInTheDocument();
    expect(document.querySelector('.settings-profile-banner')).not.toBeInTheDocument();
    const current = within(screen.getByRole('region', { name: 'Current values' }));
    expect(current.getByRole('button', { name: 'Save selected profile' })).toBeEnabled();
    expect(current.getByRole('button', { name: 'Save as new' })).toBeEnabled();
    fireEvent.click(current.getByRole('button', { name: 'Reset options to defaults' }));
    expect(props.onReset).toHaveBeenCalledOnce();
    expect(current.getByRole('status')).toHaveTextContent('Options reset to defaults.');
    preview('Creative');
    expect(screen.queryByRole('button', { name: 'Reset options to defaults' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save selected profile' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Revert' })).toBeEnabled();
    expect(props.onApply).not.toHaveBeenCalled();
    preview('Precise · Selected · Editing');
    expect(screen.getByRole('region', { name: 'Current values' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save selected profile' })).toBeVisible();
  });
  it('uses the selected runtime schema in current values, preview and defaults without exposing saved secrets', async () => {
    const provider = 'custom.profile-engine';
    const window = schemaOption({ key: 'window', flag: '--window', target: 'launch', group: 'custom-group', kind: { type: 'integer' }, runtime_default: '12' });
    const credential = schemaOption({ key: 'credential', flag: '--credential', target: 'launch', group: 'custom-group', kind: { type: 'text' } });
    credential.sensitive = { certainty: 'documented', value: true };
    credential.runtime_default = { certainty: 'documented', value: { literal: 'DEFAULT-SECRET' } };
    vi.spyOn(api, 'providerOptionSchema').mockResolvedValue(effectiveSchema([], [window, credential]));
    const runtimeConfig = { ...testConfig, active_provider: provider, active_runtime: 'build-one', temperature: 0.7, top_p: 0.9,
      provider_options: { [provider]: { window: 5, credential: 'CURRENT-SECRET', retired: 'RETIRED-SECRET' } } } satisfies api.AppConfig;
    const saved: ProfileViewItem = { id: 'saved-engine', name: 'Engine saved', provider, scope: 'global', settings: {
      provider_options: { [provider]: { window: 9, credential: 'PREVIEW-SECRET' } } } };
    const { container, onApply, onReset } = mount({ items: [saved], activeId: saved.id, defaultProfileId: saved.id,
      currentSettings: runtimeConfig, defaults: { ...runtimeConfig, provider_options: { [provider]: {} } }, runtimeConfig });
    const detail = within(container.querySelector('.settings-profile-detail') as HTMLElement);
    expect(detail.queryByText('Temperature')).not.toBeInTheDocument();
    expect(await detail.findByText('--window')).toBeVisible();
    expect(detail.getByText('5')).toBeVisible();
    expect(detail.getByText('Retired')).toBeVisible();
    expect(detail.getByText(/Needs a compatibility check/)).toBeVisible();
    preview('Engine saved · Selected · Default profile');
    expect(detail.getByText('--window')).toBeVisible();
    expect(detail.getByText('9')).toBeVisible();
    fireEvent.click(container.querySelector('.settings-profile-defaults > summary')!);
    const defaults = within(container.querySelector('.settings-profile-defaults') as HTMLElement);
    expect(defaults.getByText('--window')).toBeVisible();
    expect(defaults.getByText('12')).toBeVisible();
    expect(defaults.queryByText('Temperature')).not.toBeInTheDocument();
    for (const secret of ['CURRENT-SECRET', 'PREVIEW-SECRET', 'RETIRED-SECRET', 'DEFAULT-SECRET']) expect(container).not.toHaveTextContent(secret);
    expect(api.providerOptionSchema).toHaveBeenCalledWith(runtimeConfig);
    expect(onApply).not.toHaveBeenCalled(); expect(onReset).not.toHaveBeenCalled();
    expect(runtimeConfig.provider_options[provider].credential).toBe('CURRENT-SECRET');
  });
  it('selects a profile directly from the persistent banner before a model is chosen', async () => {
    const { onApply } = mount({ full: false, modelPath: '' });
    const picker = screen.getByRole('combobox', { name: 'Settings profiles' });
    fireEvent.click(picker);
    const creativeOption = screen.getByRole('option', { name: 'Creative' });
    expect(creativeOption).toHaveAccessibleDescription('Global');
    fireEvent.click(creativeOption);
    await waitFor(() => expect(onApply).toHaveBeenCalledWith('creative'));
  });
  it('previews only the selected engine settings while keeping stored native settings intact', () => {
    const currentSettings = { active_provider: 'mlx-vlm' as const, active_runtime: 'synthetic-mlx', active_backend: 'cuda', active_build: 'old-native-build', ngl: 20,
      provider_options: { 'mlx-vlm': { kv_bits: 4 }, vllm: { gpu_memory_utilization: 0.9 } } };
    const { container } = mount({ currentSettings });
    const details = within(container.querySelector('.settings-profile-detail') as HTMLElement);
    expect(details.getByText('Kv bits')).toBeVisible();
    expect(details.queryByText('GPU layers')).not.toBeInTheDocument();
    expect(details.queryByText('cuda')).not.toBeInTheDocument();
    expect(details.queryByText('old-native-build')).not.toBeInTheDocument();
    expect(details.queryByText('Gpu memory utilization')).not.toBeInTheDocument();
    expect(currentSettings.ngl).toBe(20);
  });
  it.each([
    ['en', 'Save as new', 'Create new profile', 'Select this profile'], ['ko', '새 프로필로 저장', '새 프로필 생성', '이 프로필 선택'],
    ['ja', '新規として保存', '新しいプロファイルを作成', 'このプロファイルを選択'], ['zh', '另存为新预设', '创建新预设', '选择此预设'],
  ] as const)('keeps creation and profile selection distinct in every layout in %s', (locale, name, create, select) => {
    const props = mount({}, locale);
    for (const full of [true, false]) for (const state of ['named', 'working'] as const) {
      props.rerenderControl({ full, state });
      expect(screen.getAllByRole('button', { name })).toHaveLength(1);
      expect(document.querySelectorAll('.settings-profile-group-heading button')).toHaveLength(0);
    }
    props.rerenderControl({ full: true });
    preview('Creative');
    expect(screen.getByRole('button', { name: select })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name }));
    expect(screen.getByRole('button', { name: create })).toBeDisabled();
  });

  it('shows the current profile identity once above its values and retains the preview identity', () => {
    mount();
    expect(screen.getAllByRole('heading', { name: 'Precise' })).toHaveLength(1);
    expect(screen.getByRole('heading', { name: 'Current values' })).toBeVisible();
    preview('Creative');
    expect(within(screen.getByRole('region', { name: 'Preview' })).getByRole('heading', { name: 'Creative' })).toBeVisible();
  });

  it('pairs runtime options with their values in current settings, previews and defaults', () => {
    const args = ['--jinja', '--load-mode', 'mmap', '--lazy-mode', 'on', '--override-tensor', 'per_layer_token_embd.weight=CPU'];
    const props = mount({
      currentSettings: { server_args: args },
      items: items.map(item => item.id === 'creative' ? { ...item, settings: { server_args: ['--load-mode', 'none'] } } : item),
      defaults: { server_args: ['--lazy-mode', 'off'] },
    });
    const current = screen.getByRole('region', { name: 'Current values' });
    const rows = within(current).getAllByRole('listitem');
    expect(rows.map(row => [...row.querySelectorAll('code')].map(code => code.textContent))).toEqual([
      ['--jinja'], ['--load-mode', 'mmap'], ['--lazy-mode', 'on'], ['--override-tensor', 'per_layer_token_embd.weight=CPU'],
    ]);
    preview('Creative');
    expect([...within(screen.getByRole('region', { name: 'Preview' })).getByRole('listitem').querySelectorAll('code')].map(code => code.textContent)).toEqual(['--load-mode', 'none']);
    fireEvent.click(document.querySelector('.settings-profile-defaults > summary')!);
    expect([...document.querySelectorAll('.settings-profile-defaults .settings-profile-arguments code')].map(code => code.textContent)).toEqual(['--lazy-mode', 'off']);
    fireEvent.click(screen.getByRole('button', { name: 'Close preview' }));
    expect(within(screen.getByRole('region', { name: 'Current values' })).getByText('mmap')).toBeVisible();
    expect(props.currentSettings.server_args).toEqual(args);
    expect(props.onApply).not.toHaveBeenCalled();
  });

  it('preserves argument order, repeats and complete values when grouping runtime arguments', () => {
    const path = 'models/My Models/adapter file.gguf';
    const tensor = 'blk\\.\\d+\\.ffn.*=CPU,per_layer_token_embd.weight=CPU';
    const args = ['--control-vector-layer-range', '-1', '8', '--override-tensor', tensor, '--control-vector', path,
      '--override-tensor=output.weight=CPU', '--future-option', 'value with spaces, commas=kept', '--', '--未知', '-', '-0.5', '--jinja', '--cache-ram', '--no-warmup'];
    mount({ currentSettings: { server_args: args }, runtimeOptions: parseRuntimeHelp([
      '--control-vector-layer-range START END  range', '--override-tensor PATTERN  placement', '--control-vector FNAME  path',
      '--jinja  use templates', '--cache-ram N  cache', '--no-warmup  skip warmup',
    ].join('\n')) });
    const rows = within(screen.getByRole('region', { name: 'Current values' })).getAllByRole('listitem');
    expect(rows.map(row => [...row.querySelectorAll('code')].map(code => code.textContent))).toEqual([
      ['--control-vector-layer-range', '-1', '8'], ['--override-tensor', tensor], ['--control-vector', path],
      ['--override-tensor', 'output.weight=CPU'], ['--future-option', 'value with spaces, commas=kept'], ['--'], ['--未知'], ['-', '-0.5'],
      ['--jinja'], ['--cache-ram'], ['--no-warmup'],
    ]);
  });
  it('resets the selected profile draft without applying the preview or changing saved profiles', () => {
    const props = mount({ blocked: true });
    preview('Creative');
    const reset = screen.getByRole('button', { name: 'Reset options to defaults' });
    expect(reset).toHaveAccessibleDescription('Model and connection settings and conversation instructions are kept. Engine options that need review are kept too.');
    expect(screen.queryByText(/Reset all options in the selected profile/)).not.toBeInTheDocument();
    fireEvent.click(reset);
    expect(props.onReset).toHaveBeenCalledOnce();
    expect(screen.getByRole('status')).toHaveTextContent('Options reset to defaults.');
    expect(screen.queryByRole('region', { name: 'Preview' })).not.toBeInTheDocument();
    expect(props.onApply).not.toHaveBeenCalled();
    expect(props.onSaveAs).not.toHaveBeenCalled();
  });

  it.each([
    ['en', true, 'Reset options to defaults', 'Options reset to defaults.'],
    ['en', false, 'Reset options to defaults', 'Options already use defaults.'],
    ['ko', true, '옵션을 기본값으로 되돌리기', '옵션을 기본값으로 되돌렸습니다.'],
    ['ko', false, '옵션을 기본값으로 되돌리기', '옵션이 이미 기본값입니다.'],
    ['ja', true, 'オプションを既定値に戻す', '既定値に戻しました。'],
    ['ja', false, 'オプションを既定値に戻す', 'オプションはすでに既定値です。'],
    ['zh', true, '将选项恢复为默认值', '已将选项恢复为默认值。'],
    ['zh', false, '将选项恢复为默认值', '选项已在使用默认值。'],
  ] as const)('announces reset results in %s when values changed is %s', (locale, changed, label, message) => {
    const props = mount({ onReset: vi.fn(() => changed) }, locale);
    expect(screen.queryByText(message)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(screen.getByRole('status')).toHaveTextContent(message);
    expect(props.onReset).toHaveBeenCalledOnce();
    expect(props.onApply).not.toHaveBeenCalled();
    expect(props.onSaveAs).not.toHaveBeenCalled();
  });

  it('keeps repeated reset feedback visible for a fresh interval then restores the profile status', async () => {
    vi.useFakeTimers();
    try {
      const props = mount({ onReset: vi.fn(() => false) });
      const reset = screen.getByRole('button', { name: 'Reset options to defaults' });
      fireEvent.click(reset);
      expect(screen.getByRole('status')).toHaveTextContent('Options already use defaults.');
      await act(() => vi.advanceTimersByTime(3000));
      fireEvent.click(reset);
      await act(() => vi.advanceTimersByTime(3000));
      expect(screen.getByRole('status')).toHaveTextContent('Options already use defaults.');
      expect(props.onReset).toHaveBeenCalledTimes(2);
      await act(() => vi.advanceTimersByTime(1000));
      expect(screen.queryByText('Options already use defaults.')).not.toBeInTheDocument();
      expect(screen.getByText('Global profile · selected for this model')).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows saved profile scopes together without presets and separates preview from the saved profile', () => {
    const props = mount();
    expect(screen.queryByRole('region', { name: 'Preset profiles' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Balanced' })).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Global profiles' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Model profiles' })).not.toBeInTheDocument();
    const activeChip = screen.getByRole('button', { name: 'Precise · Selected' });
    expect(activeChip).toHaveClass('settings-profile-chip--active');
    preview('Creative');
    const card = screen.getByRole('region', { name: 'Preview' });
    expect(within(card).getByText('0.9')).toBeInTheDocument();
    expect(within(card).getByText('Write freely.')).toBeInTheDocument();
    expect(activeChip).toHaveClass('settings-profile-chip--active');
    expect(screen.getByRole('button', { name: 'Creative' })).toHaveAttribute('aria-pressed', 'true');
    expect(props.onApply).not.toHaveBeenCalled();
    preview('Creative');
    expect(screen.queryByRole('region', { name: 'Preview' })).not.toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Current values' })).getByText('0.2')).toBeInTheDocument();
  });

  it('applies a preview through its explicit action and returns focus to the profile choice', async () => {
    let complete!: () => void;
    const onApply = vi.fn(() => new Promise<void>(resolve => { complete = resolve; }));
    mount({ onApply }); preview('Creative');
    const apply = screen.getByRole('button', { name: 'Select this profile' });
    apply.focus();
    fireEvent.click(apply);
    expect(onApply).toHaveBeenCalledWith('creative');
    expect(screen.getByRole('region', { name: 'Preview' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Select this profile' })).toBeDisabled();
    await act(async () => complete());
    expect(screen.queryByRole('region', { name: 'Preview' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Creative' })).toHaveFocus();
  });

  it('retains the preview and offers retry when application fails', async () => {
    const onApply = vi.fn().mockRejectedValueOnce(new Error('Save conflict')).mockResolvedValue(undefined);
    mount({ onApply }); preview('Creative');
    fireEvent.click(screen.getByRole('button', { name: 'Select this profile' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Save conflict');
    expect(screen.getByRole('region', { name: 'Preview' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Select this profile' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Preview' })).not.toBeInTheDocument());
  });

  it('keeps the selected profile identity while previewing saved values during editing', () => {
    const props = mount({ state: 'working', basedOnId: 'precise', currentSettings: { temperature: 0.4 } });
    expect(screen.getByText('Global profile · unsaved changes')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Precise · Selected · Editing' })).toHaveClass('settings-profile-chip--active');
    expect(within(screen.getByRole('region', { name: 'Current values' })).getByText('0.4')).toBeInTheDocument();
    preview('Precise · Selected · Editing');
    expect(within(screen.getByRole('region', { name: 'Preview' })).getByText('0.2')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save Precise' })).not.toBeInTheDocument();
    expect(props.onApply).not.toHaveBeenCalled();
  });

  it('keeps the named editing banner and its actions available in compact mode', async () => {
    const props = mount({ state: 'working', basedOnId: 'precise', full: false });
    expect(screen.getByRole('heading', { name: 'Precise · Editing' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Preset profiles' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save as new' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Revert' }));
    await waitFor(() => expect(props.onRevert).toHaveBeenCalledOnce());
  });

  it('keeps creating a profile separate from applying a preview', async () => {
    const props = mount({ state: 'working', basedOnId: 'precise' });
    preview('Creative');
    expect(screen.queryByRole('button', { name: /Update with working/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save Creative' })).not.toBeInTheDocument();
    openCreate();
    fireEvent.change(screen.getByLabelText('Profile name'), { target: { value: 'From current values' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create new profile' }));
    await waitFor(() => expect(props.onSaveAs).toHaveBeenCalledWith('From current values', 'global'));
    expect(props.onApply).not.toHaveBeenCalled();
  });

  it('retains the selected name after saving or reverting edits', () => {
    const props = mount({ state: 'working', full: false });
    expect(screen.getByRole('heading', { name: 'Precise · Editing' })).toBeInTheDocument();
    props.rerenderControl({ state: 'named' });
    expect(screen.getByRole('heading', { name: 'Precise' })).toBeInTheDocument();
    expect(screen.getByText('Global profile · selected for this model')).toBeInTheDocument();
    expect(screen.queryByText('Unsaved changes')).not.toBeInTheDocument();
  });

  it('keeps the defaults summary read only', () => {
    mount();
    const defaults = screen.getByText('Defaults').closest('details')!;
    expect(within(defaults).getByText(/Default \(Upstream reference\): 0\.8/)).toBeInTheDocument();
    expect(within(defaults).queryByText(/using .* default/)).not.toBeInTheDocument();
    expect(within(defaults).queryByRole('button')).not.toBeInTheDocument();
  });

  it('previews inherited defaults even when no scalar values are stored', () => {
    mount({ items: [{ id: 'default', name: 'Default', scope: 'global', settings: { runtime_defaults: ['temperature', 'top_p', 'ctx_size'], chat_options: {} }, deletable: false }], activeId: 'default', defaultProfileId: 'default' });
    preview('Default · Selected · Default profile');
    const card = within(screen.getByRole('region', { name: 'Preview' }));
    expect(card.getByText('Temperature').nextElementSibling).toHaveTextContent(/Default \(Upstream reference\): 0\.8/);
    expect(card.getByText('Top P').nextElementSibling).toHaveTextContent(/Default \(Upstream reference\): 0\.9/);
    expect(card.getByText('Context size').nextElementSibling).toHaveTextContent('App default: 4096');
    expect(card.queryByText(/using .* default/)).not.toBeInTheDocument();
  });

  it('shows inherited app and runtime values without replacing overrides or saving them', () => {
    const props = mount({
      currentSettings: { ctx_size: 777, batch_size: 888, threads: 99, temperature: 0.2, ubatch_size: 512, runtime_defaults: ['ctx_size', 'batch_size', 'threads'] },
      runtimeOptions: parseRuntimeHelp('--batch-size N        batch (default: 1024)\n--threads N        threads (default: -1)'), runtimeVerified: true,
    }, 'ko');
    const card = within(screen.getByRole('region', { name: '현재 설정' }));
    expect(card.getByText('컨텍스트 크기').nextElementSibling).toHaveTextContent('4096 (앱 기본값 사용 중)');
    expect(card.getByText('배치 크기').nextElementSibling).toHaveTextContent('1024 (런타임 기본값 사용 중)');
    expect(card.getByText('CPU 스레드').nextElementSibling).toHaveTextContent('-1 (자동 선택)');
    expect(card.getByText('온도').nextElementSibling).toHaveTextContent('0.2');
    expect(card.getByText('온도').nextElementSibling).not.toHaveTextContent('사용 중');
    expect(card.getByText('컨텍스트 크기').nextElementSibling?.querySelector('.default-value-number')).toHaveTextContent('4096');
    expect(card.getByText('컨텍스트 크기').nextElementSibling?.querySelector('.default-value .app-badge')).toHaveTextContent(/^기본$/);
    expect(card.getByText('컨텍스트 크기').closest('.settings-profile-value')).not.toHaveClass('settings-profile-value--custom');
    expect(card.getByText('온도').closest('.settings-profile-value')).toHaveClass('settings-profile-value--custom');
    expect(card.getByText('물리 배치 크기').closest('.settings-profile-value')).not.toHaveClass('settings-profile-value--custom');
    expect(props.onApply).not.toHaveBeenCalled();
    expect(props.onSaveAs).not.toHaveBeenCalled();
    expect(props.currentSettings.batch_size).toBe(888);
  });

  it('switches between the current and preview runtime defaults without mixing their values', async () => {
    let resolve!: (value: api.RuntimeCapabilities) => void;
    vi.mocked(api.rtProbe).mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const gpu = { gpu_ids: ['runtime:vulkan:Vulkan0'], main_gpu: 'runtime:vulkan:Vulkan0', split_mode: 'single' as const, tensor_split: [] };
    const alternate = { id: 'alternate', name: 'Another runtime', scope: 'global' as const,
      settings: { active_backend: 'vulkan', active_build: 'other', batch_size: 111, runtime_defaults: ['batch_size'], gpu } };
    mount({ items: [...items, alternate], currentSettings: { active_backend: 'vulkan', active_build: 'current', batch_size: 777, runtime_defaults: ['batch_size'], gpu },
      gpuDevices: [{ name: 'Vulkan0 · Current device', stable_id: 'runtime:vulkan:Vulkan0', vendor: 'unknown', integrated: false }],
      runtimeOptions: parseRuntimeHelp('--batch-size N        batch (default: 1024)'), runtimeVerified: true });
    preview('Another runtime');
    expect(api.rtProbe).toHaveBeenLastCalledWith('vulkan', 'other');
    const card = within(screen.getByRole('region', { name: 'Preview' }));
    expect(card.getByText('Batch size').nextElementSibling).not.toHaveTextContent('1024');
    expect(card.queryByText('Vulkan0 · Current device')).not.toBeInTheDocument();
    expect(card.getAllByText('Vulkan0')).toHaveLength(2);
    await act(async () => resolve({ backend: 'vulkan', build: 'other', flags: [], devices: ['Vulkan0: Preview device'], diagnostics: [],
      server_help: '--batch-size N        batch (default: 512)' } as unknown as api.RuntimeCapabilities));
    expect(card.getByText('Batch size').nextElementSibling).toHaveTextContent('Runtime default: 512');
    expect(card.getAllByText('Vulkan0 · Preview device')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Close preview' }));
    expect(within(screen.getByRole('region', { name: 'Current values' })).getByText('Batch size').nextElementSibling).toHaveTextContent('1024 (using runtime default)');
    expect(within(screen.getByRole('region', { name: 'Current values' })).getAllByText('Vulkan0 · Current device')).toHaveLength(2);
  });

  it('lists GPU placement fields on separate rows by device name without losing unreported ids', () => {
    const gpu = { draft_gpu_id: 'runtime:vulkan:Vulkan1', gpu_ids: ['runtime:vulkan:Vulkan0', 'runtime:vulkan:Vulkan1'], main_gpu: 'runtime:vulkan:Vulkan0', split_mode: 'layer' as const, tensor_split: [] };
    const saved = { id: 'placed', name: 'Placed', scope: 'global' as const, settings: { gpu: { ...gpu, gpu_ids: ['pci:0000:03:00.0'], main_gpu: null, draft_gpu_id: null } } };
    const props = mount({ items: [...items, saved], currentSettings: { gpu }, defaults: { gpu },
      gpuDevices: [{ name: 'Vulkan0 · Example GPU', stable_id: 'runtime:vulkan:Vulkan0', vendor: 'amd', integrated: false }] });
    const summary = (region: HTMLElement) => within(within(region).getByText('GPU placement').nextElementSibling as HTMLElement);
    const devices = (list: ReturnType<typeof summary>, label: string) => [...list.getByText(label).nextElementSibling!.children].map(item => [item.textContent, item.getAttribute('title')]);
    const current = screen.getByRole('region', { name: 'Current values' });
    const rows = summary(current);
    expect(rows.getAllByRole('term').map(term => term.textContent)).toEqual(['Selected GPUs', 'Main GPU', 'Split mode', 'Tensor split', 'Draft GPU']);
    expect(devices(rows, 'Selected GPUs')).toEqual([['Vulkan0 · Example GPU', 'runtime:vulkan:Vulkan0'], ['Vulkan1', 'runtime:vulkan:Vulkan1']]);
    expect(devices(rows, 'Draft GPU')).toEqual([['Vulkan1', 'runtime:vulkan:Vulkan1']]);
    expect(rows.getByText('Split mode').nextElementSibling).toHaveTextContent('layer');
    expect(rows.getByText('Tensor split').nextElementSibling).toHaveTextContent('None');
    expect(within(current).getByText('GPU placement').closest('.settings-profile-value')).toHaveClass('settings-profile-value--custom');
    expect(within(current).queryByText(/runtime:vulkan/)).not.toBeInTheDocument();
    expect(summary(screen.getByText('Defaults').closest('details')!).getByText('Main GPU').nextElementSibling).toHaveTextContent('Vulkan0 · Example GPU');
    preview('Placed');
    const previewRows = summary(screen.getByRole('region', { name: 'Preview' }));
    expect(devices(previewRows, 'Selected GPUs')).toEqual([['pci:0000:03:00.0', 'pci:0000:03:00.0']]);
    expect(previewRows.getByText('Main GPU').nextElementSibling).toHaveTextContent('None');
    expect(props.currentSettings.gpu).toEqual(gpu);
  });

  it.each(['models/example.gguf', ''])('creates a shared profile with model selection %s only after saving the name', async modelPath => {
    const props = mount({ modelPath }); openCreate();
    expect(screen.getByLabelText('Profile name')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Create new profile' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Profile name'), { target: { value: '  Clear answers  ' } });
    expect(props.onSaveAs).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Create new profile' }));
    await waitFor(() => expect(screen.queryByLabelText('Profile name')).not.toBeInTheDocument());
    expect(props.onSaveAs).toHaveBeenCalledWith('Clear answers', 'global');
  });

  it('preserves typed names after save failure and does not create duplicate requests while saving', async () => {
    let fail!: (error: Error) => void;
    const onSaveAs = vi.fn(() => new Promise<void>((_resolve, reject) => { fail = reject; }));
    mount({ onSaveAs }); openCreate();
    fireEvent.change(screen.getByLabelText('Profile name'), { target: { value: 'Retry this name' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create new profile' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create new profile' }));
    expect(onSaveAs).toHaveBeenCalledOnce();
    await act(async () => fail(new Error('Storage unavailable')));
    expect(screen.getByLabelText('Profile name')).toHaveValue('Retry this name');
    expect(screen.getByRole('alert')).toHaveTextContent('Storage unavailable');
  });


  it.each([
    { action: 'create', confirmation: 'native composition', isComposing: true, keyCode: 13 },
    { action: 'rename', confirmation: 'native composition', isComposing: true, keyCode: 13 },
    { action: 'create', confirmation: '229 fallback', isComposing: false, keyCode: 229 },
    { action: 'rename', confirmation: '229 fallback', isComposing: false, keyCode: 229 },
    { action: 'create', confirmation: 'compositionend before Enter', isComposing: false, keyCode: 13, committed: true },
    { action: 'rename', confirmation: 'compositionend before Enter', isComposing: false, keyCode: 13, committed: true },
  ] as const)('keeps $action name editing open for $confirmation Enter, then submits the complete name once', async scenario => {
    const { action, isComposing, keyCode } = scenario;
    const committed = 'committed' in scenario;
    const props = mount();
    const before = structuredClone({ items: props.items, settings: props.currentSettings, prompt: props.currentPrompt });
    if (action === 'create') openCreate();
    else fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    const input = screen.getByLabelText('Profile name');
    const name = '한글 이름 日本語';
    if (committed) {
      fireEvent.keyDown(input, { key: 'Unidentified', keyCode: 229 });
      fireEvent.input(input, { target: { value: name }, inputType: 'insertFromComposition', isComposing: true });
      fireEvent.compositionEnd(input, { data: '日本語' });
    } else {
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: name } });
    }
    const nativeDefaultAvailable = fireEvent.keyDown(input, { key: 'Enter', keyCode, isComposing });
    expect(props.onSaveAs).not.toHaveBeenCalled();
    expect(props.onRename).not.toHaveBeenCalled();
    expect(input).toBeVisible();
    expect(input).toHaveValue(name);
    expect(input).toHaveFocus();
    expect(nativeDefaultAvailable).toBe(!committed);
    expect({ items: props.items, settings: props.currentSettings, prompt: props.currentPrompt }).toEqual(before);

    fireEvent.compositionEnd(input, { data: '日本語' });
    fireEvent.keyUp(input, { key: 'Enter', keyCode: 13 });
    expect(fireEvent.keyDown(input, { key: 'Enter', keyCode: 13, isComposing: false })).toBe(false);
    await waitFor(() => expect(screen.queryByLabelText('Profile name')).not.toBeInTheDocument());
    expect(vi.mocked(props.onSaveAs).mock.calls).toEqual(action === 'create' ? [[name, 'global']] : []);
    expect(vi.mocked(props.onRename).mock.calls).toEqual(action === 'rename' ? [['precise', name]] : []);
    expect(props.onApply).not.toHaveBeenCalled();
    expect(props.onDelete).not.toHaveBeenCalled();
    expect(props.onSetDefault).not.toHaveBeenCalled();
    expect({ items: props.items, settings: props.currentSettings, prompt: props.currentPrompt }).toEqual(before);
  });

  it('renames separately from updating profile values', async () => {
    const props = mount(); fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    fireEvent.change(screen.getByLabelText('Profile name'), { target: { value: 'Renamed' } });
    fireEvent.keyDown(screen.getByLabelText('Profile name'), { key: 'Enter' });
    await waitFor(() => expect(screen.queryByLabelText('Profile name')).not.toBeInTheDocument());
    expect(props.onRename).toHaveBeenCalledWith('precise', 'Renamed');
    expect(props.onSaveAs).not.toHaveBeenCalled(); expect(props.onApply).not.toHaveBeenCalled();
  });

  it('requires confirmation to delete a profile and preserves the action if deletion fails', async () => {
    const onDelete = vi.fn().mockRejectedValue(new Error('Delete failed'));
    mount({ onDelete }); fireEvent.click(screen.getByRole('button', { name: 'Delete profile' }));
    expect(onDelete).not.toHaveBeenCalled();
    const confirm = within(screen.getByRole('dialog', { name: /^Delete “/ }));
    await waitFor(() => expect(confirm.getByRole('button', { name: 'Cancel' })).toHaveFocus());
    fireEvent.click(confirm.getByRole('button', { name: 'Delete profile' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Delete failed');
    expect(screen.getByRole('dialog', { name: /^Delete “/ })).toBeInTheDocument();
  });

  it('confirms deletion of a previewed profile without applying it', async () => {
    const props = mount(); preview('Creative');
    fireEvent.click(screen.getByRole('button', { name: 'Delete profile' }));
    const confirm = within(screen.getByRole('dialog', { name: /^Delete “/ }));
    expect(confirm.getByText('Delete “Creative”?')).toBeInTheDocument();
    expect(confirm.getByText('Models using this profile will switch to the default profile, “Everyday”.')).toBeInTheDocument();
    fireEvent.click(confirm.getByRole('button', { name: 'Delete profile' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /^Delete “/ })).not.toBeInTheDocument());
    expect(props.onDelete).toHaveBeenCalledWith('creative');
    expect(props.onApply).not.toHaveBeenCalled();
  });

  it('keeps deletion modal busy until the one pending operation completes', async () => {
    let finish!: () => void;
    const onDelete = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    mount({ onDelete });
    fireEvent.click(screen.getByRole('button', { name: 'Delete profile' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete “Precise”?' });
    const remove = within(dialog).getByRole('button', { name: 'Delete profile' });
    fireEvent.click(remove);
    fireEvent.click(remove);
    expect(onDelete).toHaveBeenCalledOnce();
    expect(remove).toBeDisabled();
    fireEvent(dialog, new Event('cancel', { bubbles: true, cancelable: true }));
    expect(dialog).toBeVisible();
    await act(async () => finish());
    expect(screen.queryByRole('dialog', { name: 'Delete “Precise”?' })).not.toBeInTheDocument();
  });

  it.each([
    ['en', 'Delete profile', 'The default profile cannot be deleted. Set another profile as the default first.'],
    ['ko', '프로필 삭제', '기본 프로필은 삭제할 수 없습니다. 먼저 다른 프로필을 기본으로 지정하세요.'],
    ['ja', 'プロファイルを削除', '既定のプロファイルは削除できません。先に別のプロファイルを既定に設定してください。'],
    ['zh', '删除预设', '无法删除默认预设。请先将其他预设设为默认。'],
  ] as const)('explains in %s why the designated default profile cannot be deleted', (locale, label, hint) => {
    const props = mount({ items: [defined(items[1]), { ...defined(items[2]), deletionReason: 'default', deletable: false }], defaultProfileId: 'precise' }, locale);
    const remove = screen.getByRole('button', { name: label });
    expect(remove).toBeDisabled();
    expect(remove).toHaveAccessibleDescription(hint);
    expect(screen.getByText(hint)).toBeVisible();
    fireEvent.click(remove);
    expect(props.onDelete).not.toHaveBeenCalled();
    expect(screen.queryByRole('group', { name: label })).not.toBeInTheDocument();
  });

  it('prevents an open confirmation from deleting a profile that has become the default', () => {
    const props = mount();
    fireEvent.click(screen.getByRole('button', { name: 'Delete profile' }));
    props.rerenderControl({ defaultProfileId: 'precise' });
    const confirm = within(screen.getByRole('dialog', { name: /^Delete “/ }));
    const remove = confirm.getByRole('button', { name: 'Delete profile' });
    expect(remove).toBeDisabled();
    expect(screen.getByRole('dialog', { name: /^Delete “/ })).toHaveAccessibleDescription(/The default profile cannot be deleted/);
    fireEvent.click(remove);
    expect(props.onDelete).not.toHaveBeenCalled();
    fireEvent.click(confirm.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog', { name: /^Delete “/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete profile' })).toBeDisabled();
  });

  it('allows deleting the selected nondefault profile after explaining the fallback', async () => {
    const props = mount();
    const remove = screen.getByRole('button', { name: 'Delete profile' });
    expect(remove).toBeEnabled();
    fireEvent.click(remove);
    const confirm = within(screen.getByRole('dialog', { name: /^Delete “/ }));
    expect(confirm.getByText('Models using this profile will switch to the default profile, “Everyday”.')).toBeVisible();
    fireEvent.click(confirm.getByRole('button', { name: 'Delete profile' }));
    await waitFor(() => expect(props.onDelete).toHaveBeenCalledWith('precise'));
  });

  it.each([
    ['en', 'Default profile', 'Set as default'],
    ['ko', '기본 프로필', '기본 프로필로 지정'],
    ['ja', '既定のプロファイル', '既定に設定'],
    ['zh', '默认预设', '设为默认'],
  ] as const)('shows the %s default designation independently of the profile name', (locale, badge, action) => {
    const props = mount({ defaultProfileId: 'precise', full: false }, locale);
    expect(screen.getByRole('heading', { name: 'Precise' })).toBeVisible();
    expect(screen.getByText(badge)).toBeVisible();
    props.rerenderControl({ full: true });
    expect(screen.queryByRole('button', { name: action })).not.toBeInTheDocument();
    expect(document.querySelector('.settings-profile-chip--active .settings-profile-default-badge')).toHaveTextContent(badge);
  });

  it.each(['current', 'preview'] as const)('designates a %s profile without applying or saving unsaved option values', async target => {
    const props = mount({ state: 'working', blocked: true });
    if (target === 'preview') preview('Creative');
    const button = screen.getByRole('button', { name: 'Set as default' });
    expect(button).toBeEnabled();
    expect(button).not.toHaveAttribute('aria-describedby');
    fireEvent.click(button);
    await waitFor(() => expect(props.onSetDefault).toHaveBeenCalledWith(target === 'current' ? 'precise' : 'creative'));
    expect(props.onApply).not.toHaveBeenCalled();
    expect(props.onSaveAs).not.toHaveBeenCalled();
  });

  it('retains the previous default and permits retry when changing the default fails', async () => {
    let fail!: (reason: Error) => void;
    const onSetDefault = vi.fn().mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { fail = reject; })).mockResolvedValue(undefined);
    const props = mount({ onSetDefault });
    fireEvent.click(screen.getByRole('button', { name: 'Set as default' }));
    expect(screen.getByRole('button', { name: 'Set as default' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Delete profile' })).toBeDisabled();
    await act(async () => { fail(new Error('Could not save default')); });
    expect(screen.getByRole('alert')).toHaveTextContent('Could not save default');
    expect(screen.getByRole('button', { name: 'Everyday · Default profile' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Set as default' }));
    await waitFor(() => expect(onSetDefault).toHaveBeenCalledTimes(2));
    props.rerenderControl({ defaultProfileId: 'precise' });
    expect(screen.getByRole('button', { name: 'Precise · Selected · Default profile' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete profile' })).toBeDisabled();
    preview('Everyday');
    expect(screen.getByRole('button', { name: 'Delete profile' })).toBeEnabled();
  });

  it('prevents confirmation from deleting a profile that no longer exists', () => {
    const props = mount();
    fireEvent.click(screen.getByRole('button', { name: 'Delete profile' }));
    props.rerenderControl({ items: [defined(items[1])], activeId: 'creative' });
    const remove = within(screen.getByRole('dialog', { name: /^Delete “/ })).getByRole('button', { name: 'Delete profile' });
    expect(remove).toBeDisabled();
    fireEvent.click(remove);
    expect(props.onDelete).not.toHaveBeenCalled();
  });

  it('allows previews and reverting invalid edits while blocking apply and creation', async () => {
    const props = mount({ blocked: true, state: 'working', basedOnId: 'precise' });
    preview('Creative');
    expect(screen.getByRole('region', { name: 'Preview' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Select this profile' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save as new' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Rename' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Revert' }));
    await waitFor(() => expect(props.onRevert).toHaveBeenCalledOnce());
  });

  it('cancels name editing and closes preview on Escape without dismissing the enclosing editor', () => {
    const parentEscape = vi.fn();
    const props = mount(); document.addEventListener('keydown', parentEscape);
    preview('Creative'); fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    fireEvent.change(screen.getByLabelText('Profile name'), { target: { value: 'Unfinished' } });
    fireEvent.keyDown(screen.getByLabelText('Profile name'), { key: 'Escape' });
    expect(screen.queryByLabelText('Profile name')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Rename' })).toHaveFocus();
    expect(screen.getByRole('region', { name: 'Preview' })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Close preview' }), { key: 'Escape' });
    expect(screen.queryByRole('region', { name: 'Preview' })).not.toBeInTheDocument();
    expect(parentEscape).not.toHaveBeenCalled(); expect(props.onRename).not.toHaveBeenCalled();
    document.removeEventListener('keydown', parentEscape);
  });

  it('reports inline actions and clears them when changing model', () => {
    const onEditingChange = vi.fn(); const props = mount({ onEditingChange });
    preview('Creative'); expect(onEditingChange).toHaveBeenLastCalledWith(false);
    openCreate(); expect(onEditingChange).toHaveBeenLastCalledWith(true);
    props.rerenderControl({ modelPath: 'models/other.gguf' });
    expect(screen.queryByLabelText('Profile name')).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Preview' })).not.toBeInTheDocument();
    expect(onEditingChange).toHaveBeenLastCalledWith(false);
  });

  it.each([
    ['ko', 'Precise · 편집 중', '공용 프로필 · 저장하지 않은 변경'],
    ['ja', 'Precise · 編集中', '共通プロファイル · 未保存の変更'],
    ['zh', 'Precise · 编辑中', '通用预设 · 未保存的更改'],
  ] as const)('provides %s named editing-state copy', (locale, title, subtitle) => {
    mount({ state: 'working', basedOnId: 'precise', full: false }, locale);
    expect(screen.getByRole('heading', { name: title })).toBeInTheDocument();
    expect(screen.getByText(subtitle)).toBeInTheDocument();
  });

  it('hides request, prompt, and runtime selection fields in benchmark mode while showing the benchmark reset hint', () => {
    mount({
      benchmark: true,
      items: [{
        id: 'precise',
        name: 'Precise',
        scope: 'global',
        settings: {
          active_provider: 'llama.cpp',
          active_backend: 'vulkan',
          active_build: 'b123',
          ctx_size: 8192,
          ngl: 24,
          temperature: 0.2,
          top_p: 0.7,
          top_k: 15,
          reasoning: 'on',
          reasoning_effort: 'high',
          chat_options: { min_p: 0.1 },
        },
        system_prompt: 'Hidden prompt',
      }],
      currentSettings: {
        active_provider: 'llama.cpp',
        active_backend: 'vulkan',
        active_build: 'b123',
        ctx_size: 8192,
        ngl: 24,
        temperature: 0.2,
        top_p: 0.7,
        top_k: 15,
        reasoning: 'on',
        reasoning_effort: 'high',
        chat_options: { min_p: 0.1 },
      },
      currentPrompt: 'Hidden prompt',
      defaultProfileId: 'precise',
    });
    expect(screen.getByText('Only benchmark launch options are reset. Model and connection settings, chat sampling values, and conversation instructions are kept.')).toBeVisible();
    const current = within(screen.getByRole('region', { name: 'Current values' }));
    expect(current.getByText('Context size')).toBeVisible();
    expect(current.getByText('8192')).toBeVisible();
    expect(current.getByText('GPU layers')).toBeVisible();
    expect(current.getByRole('heading', { name: 'Reasoning' })).toBeVisible();
    expect(current.getByText('Reasoning', { selector: 'dt' })).toBeVisible();
    for (const label of ['Sampling', 'Temperature', 'Top P', 'Top K', 'Reasoning effort', 'Min P', 'System prompt', 'Inference engine', 'Runtime', 'Runtime build']) {
      expect(current.queryByText(label)).not.toBeInTheDocument();
    }
    expect(current.queryByText('Hidden prompt')).not.toBeInTheDocument();
  });

  it('hides external request options and prompts in benchmark mode without treating them as retained unknown options', async () => {
    const provider = 'custom.bench-profile';
    const launchOption = schemaOption({ key: 'workers', flag: '--workers', target: 'launch', group: 'engine', kind: { type: 'integer' } });
    const requestOption = schemaOption({ key: 'temperature', flag: '--temperature', target: 'request', group: 'sampling', kind: { type: 'number' } });
    vi.spyOn(api, 'providerOptionSchema').mockResolvedValue(effectiveSchema([], [launchOption, requestOption]));
    const runtimeConfig: api.AppConfig = {
      ...testConfig,
      active_provider: provider,
      active_runtime: 'synthetic',
      provider_options: { [provider]: { workers: 4, temperature: 0.3 } },
    };
    mount({
      benchmark: true,
      items: [{ id: 'engine-prof', name: 'Engine profile', provider, scope: 'global', settings: runtimeConfig, system_prompt: 'Hidden prompt' }],
      activeId: 'engine-prof',
      defaultProfileId: 'engine-prof',
      currentSettings: runtimeConfig,
      currentPrompt: 'Hidden prompt',
      defaults: { ...runtimeConfig, provider_options: { [provider]: {} } },
      runtimeConfig,
    });
    const current = within(screen.getByRole('region', { name: 'Current values' }));
    expect(await current.findByText('--workers')).toBeVisible();
    expect(current.queryByText('--temperature')).not.toBeInTheDocument();
    expect(current.queryByText('System prompt')).not.toBeInTheDocument();
    expect(current.queryByText('Hidden prompt')).not.toBeInTheDocument();
    expect(current.queryByText('Needs a compatibility check')).not.toBeInTheDocument();
  });
});
