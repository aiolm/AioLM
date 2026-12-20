import { useCallback, useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { RenderResult } from '@testing-library/react';
import { I18nProvider } from '@/shared/i18n/i18n';
import { testConfig } from '@/testing/appStore';
import { defined } from '@/testing/assertDefined';
import * as api from '@/shared/api';
import { ProviderOptions, ProviderRuntimeControl } from './ProviderControls';
import { providerTelemetryCopy } from '../../lib/providerTelemetry';
import { effectiveSchema, schemaOption } from '@/testing/effectiveSchema';
import { ORDER_KEY } from '@/shared/runtime/schema/optionOrder';
import { runtimeOptionsCopy } from '@/shared/i18n/copy/runtimeOptionsCopy';
import { ProfileRuntimeSchemaContext } from '../../hooks/useProfileRuntimeSchema';

const match: { objectContaining: (value: Record<string, unknown>) => unknown } = expect;
/** The previewed command exactly as shown and copied, line breaks included. */
const commandMatcher = (text: string) => (_: string, element: Element | null) => element?.tagName === 'PRE' && element.textContent === text;
const findCommand = (text: string) => screen.findByText(commandMatcher(text));
const getCommand = (text: string) => screen.getByText(commandMatcher(text));

vi.mock('@/shared/api', async importOriginal => ({
  ...await importOriginal<typeof import('@/shared/api')>(),
  providerCatalog: vi.fn(), providerRuntimes: vi.fn(), providerOptionIssues: vi.fn(), providerRuntimeOptions: vi.fn(),
  providerOptionSchema: vi.fn(), runtimeHelpTarget: vi.fn(),
}));

// The effective schema is the runtime's catalog mapping, as the backend builds it.
beforeEach(() => {
  vi.mocked(api.runtimeHelpTarget).mockReturnValue(new Promise(() => undefined));
  vi.mocked(api.providerOptionSchema).mockImplementation(async cfg => effectiveSchema(await api.providerRuntimeOptions(api.providerOf(cfg), cfg.active_runtime ?? '')));
});

describe('runtime inventory readiness', () => {
  it('lets the user choose between two external runtimes with the same reported version', async () => {
    const provider = 'custom.synthetic';
    vi.mocked(api.providerCatalog).mockResolvedValue([{ id: provider, engine: 'Synthetic engine', server: 'engine', availability: { supported: true, detail: '' }, options: [] }]);
    const runtime: api.RuntimeInstance = { provider, id: 'build-one', engine: 'Synthetic engine', server: 'engine', version: '1.0', accelerator: 'cpu', installation: 'external', location: '/synthetic/one', available: true, problems: [] };
    vi.mocked(api.providerRuntimes).mockResolvedValue([runtime, { ...runtime, id: 'build-two', location: '/synthetic/two' }]);
    const onChange = vi.fn();
    render(<I18nProvider initialLocale="en"><ProviderRuntimeControl cfg={{ ...testConfig, active_provider: provider, active_runtime: 'build-one' }} disabled={false} onProvider={vi.fn()} onChange={onChange} onReady={vi.fn()} /></I18nProvider>);
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /build-one/ })).toBeChecked();
    // Versions under one engine are told apart by where each is installed.
    expect(screen.getByRole('radio', { name: /\/synthetic\/one/ })).toBeChecked();
    expect(screen.getByRole('radio', { name: /\/synthetic\/two/ })).not.toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: /build-two/ }));
    expect(onChange).toHaveBeenLastCalledWith({ active_runtime: 'build-two' });
    expect(onChange).toHaveBeenCalledTimes(1);
  });
  it('withdraws cached readiness while refreshing and keeps a failed inventory unconfirmed', async () => {
    vi.mocked(api.providerCatalog).mockResolvedValue([{ id: 'vllm', engine: 'vllm', server: 'synthetic', availability: { supported: true, detail: '' }, options: [] }]);
    vi.mocked(api.providerRuntimes).mockResolvedValue([{ id: 'synthetic', provider: 'vllm', engine: 'vllm', server: 'synthetic', accelerator: 'synthetic', installation: 'external', location: 'runtime', available: true, problems: [] }]);
    const onReady = vi.fn(); const onChange = vi.fn();
    const view = (revision: number) => <I18nProvider initialLocale="en"><ProviderRuntimeControl cfg={{ ...testConfig, active_provider: 'vllm', active_runtime: 'synthetic' }} disabled={false} onProvider={vi.fn()} onChange={onChange} onReady={onReady} revision={revision} /></I18nProvider>;
    const rendered = render(view(0));
    expect(onReady).toHaveBeenLastCalledWith(null);
    await waitFor(() => expect(onReady).toHaveBeenLastCalledWith(true));
    let fail!: (cause: Error) => void;
    vi.mocked(api.providerRuntimes).mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; }));
    rendered.rerender(view(1));
    await waitFor(() => expect(onReady).toHaveBeenLastCalledWith(null));
    expect(screen.getByRole('status')).toBeVisible();
    await act(async () => { fail(new Error('Synthetic inventory read failed')); });
    expect(await screen.findByText(/Synthetic inventory read failed/)).toBeVisible();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(onReady).toHaveBeenLastCalledWith(null);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('runtime-specific option controls', () => {
  it.each(['llama.cpp', 'vllm', 'mlx-vlm', 'custom.synthetic'] as const)('preserves %s benchmark request overrides and permits an explicit clear', async provider => {
    const effective = effectiveSchema([], [
      schemaOption({ key: 'workers', flag: '--workers', group: 'other', target: 'launch', kind: { type: 'integer' } }),
      schemaOption({ key: 'request-value', flag: '--request-value', group: 'other', target: 'request', kind: { type: 'number' } }),
    ]);
    vi.mocked(api.providerCatalog).mockResolvedValue([]);
    vi.mocked(api.providerRuntimes).mockResolvedValue([]);
    vi.mocked(api.providerRuntimeOptions).mockResolvedValue([]);
    vi.mocked(api.providerOptionSchema).mockResolvedValue(effective);
    vi.mocked(api.providerOptionIssues).mockResolvedValue([]);
    const onChange = vi.fn();
    const cfg: api.AppConfig = { ...testConfig, active_provider: provider, active_runtime: 'build', active_backend: 'cpu', active_build: 'build',
      provider_options: { [provider]: { workers: 8, 'request-value': 'invalid-old-override' } } };
    const view = (disabled: boolean) => <I18nProvider initialLocale="en"><ProviderOptions benchmark cfg={cfg} disabled={disabled}
      onChange={onChange} onInvalid={vi.fn()} /></I18nProvider>;
    const rendered = render(view(false));
    const request = await screen.findByLabelText(/^request-value/);
    expect(request).toBeDisabled();
    expect(screen.getByLabelText(/^--workers/)).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: runtimeOptionsCopy.en.useDefault }));
    expect(onChange).toHaveBeenLastCalledWith({ provider_options: { [provider]: { workers: 8 } } });
    rendered.rerender(view(true));
    expect(screen.getByRole('button', { name: runtimeOptionsCopy.en.useDefault })).toBeDisabled();
  });

  it('uses the same benchmark request policy with the catalog fallback and leaves normal editing enabled', async () => {
    const provider = 'vllm';
    vi.mocked(api.providerCatalog).mockResolvedValue([{ id: provider, engine: provider, server: 'synthetic', availability: { supported: true, detail: '' },
      options: [{ key: 'request-value', target: 'request', group: 'other', kind: { type: 'number' } }] }]);
    vi.mocked(api.providerRuntimes).mockResolvedValue([]);
    vi.mocked(api.providerOptionIssues).mockResolvedValue([]);
    const onChange = vi.fn();
    const cfg: api.AppConfig = { ...testConfig, active_provider: provider, active_runtime: '', provider_options: { [provider]: { 'request-value': 0 } } };
    const view = (benchmark: boolean) => <I18nProvider initialLocale="en"><ProviderOptions benchmark={benchmark} cfg={cfg} disabled={false}
      onChange={onChange} onInvalid={vi.fn()} /></I18nProvider>;
    const rendered = render(view(true));
    await screen.findByText(/request-value/);
    expect(screen.getByRole('textbox', { name: /^request-value/ })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: runtimeOptionsCopy.en.useDefault }));
    expect(onChange).toHaveBeenLastCalledWith({ provider_options: { [provider]: {} } });
    rendered.rerender(view(false));
    expect(screen.getByRole('textbox', { name: /^request-value/ })).toBeEnabled();
  });

  it.each(['build', ''])('preserves request overrides during benchmark import with runtime %s', async active_runtime => {
    const options: api.ProviderOption[] = [
      { key: 'workers', flag: '--workers', group: 'other', target: 'launch', kind: { type: 'integer' } },
      { key: 'request-value', flag: '--request-value', group: 'other', target: 'request', kind: { type: 'number' } },
    ];
    vi.mocked(api.providerCatalog).mockResolvedValue([{ id: 'vllm', engine: 'vLLM', server: 'synthetic', availability: { supported: true, detail: '' }, options }]);
    vi.mocked(api.providerRuntimes).mockResolvedValue([]);
    vi.mocked(api.providerRuntimeOptions).mockResolvedValue(options);
    vi.mocked(api.providerOptionSchema).mockResolvedValue(effectiveSchema(options));
    vi.mocked(api.providerOptionIssues).mockResolvedValue([]);
    const schemaImport = vi.spyOn(api, 'runtimeHelpImport').mockResolvedValue({
      plan: [{ key: 'workers', values: [4] }, { key: 'request-value', values: [1] }], managed: [], unrecognized: [],
    });
    const catalogImport = vi.spyOn(api, 'providerImportCommand').mockResolvedValue({ options: { workers: 4, 'request-value': 1 }, issues: [] });
    const onChange = vi.fn();
    const cfg: api.AppConfig = { ...testConfig, active_provider: 'vllm', active_runtime, provider_options: { vllm: { workers: 8, 'request-value': 0 } } };
    render(<I18nProvider initialLocale="en"><ProviderOptions benchmark cfg={cfg} disabled={false} onChange={onChange} onInvalid={vi.fn()} /></I18nProvider>);
    await screen.findByLabelText(/^--workers/);
    fireEvent.change(screen.getByRole('textbox', { name: 'Import command' }), { target: { value: '--workers 4 --request-value 1' } });
    fireEvent.click(screen.getByRole('combobox', { name: 'Command syntax' }));
    fireEvent.click(screen.getByRole('option', { name: 'POSIX argument quoting' }));
    fireEvent.click(screen.getByRole('button', { name: 'Import command' }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({
      provider_options: { vllm: match.objectContaining({ workers: 4, 'request-value': 0 }) },
    }));
    schemaImport.mockRestore();
    catalogImport.mockRestore();
  });

  it('refreshes unknown-option validation when schema and saved values change in place in an unvisited section', async () => {
    const provider = 'custom.synthetic';
    const option = (key: string) => schemaOption({ key, flag: `--${key}`, group: 'other', target: 'launch', kind: { type: 'text' } });
    const effective = effectiveSchema([], [option('first')]);
    const shared = { provider: provider as api.ProviderId, runtime: 'build', view: effective, pending: false, retry: vi.fn() };
    const values: Record<string, unknown> = { first: 'saved', added: 'keep' };
    const cfg: api.AppConfig = { ...testConfig, active_provider: provider, active_runtime: 'build', provider_options: { [provider]: values } };
    const onInvalid = vi.fn();
    const onChange = vi.fn();
    vi.mocked(api.providerCatalog).mockResolvedValue([]);
    vi.mocked(api.providerRuntimeOptions).mockResolvedValue([]);
    vi.mocked(api.providerOptionIssues).mockResolvedValue([]);
    const view = () => <I18nProvider initialLocale="en"><ProfileRuntimeSchemaContext.Provider value={shared}>
      <ProviderOptions cfg={cfg} section="sampling" disabled={false} onChange={onChange} onInvalid={onInvalid} />
    </ProfileRuntimeSchemaContext.Provider></I18nProvider>;
    const rendered = render(view());
    await waitFor(() => expect(onInvalid).toHaveBeenLastCalledWith('provider-options', true));
    expect(screen.getByRole('alert')).toHaveTextContent('added');
    effective.schema.options.push(option('added'));
    rendered.rerender(view());
    await waitFor(() => expect(onInvalid).toHaveBeenLastCalledWith('provider-options', false));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    effective.schema.options.splice(0, 1);
    values.retired = 'preserve';
    rendered.rerender(view());
    await waitFor(() => expect(onInvalid).toHaveBeenLastCalledWith('provider-options', true));
    const alerts = screen.getAllByRole('alert');
    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toHaveTextContent('first');
    expect(alerts[1]).toHaveTextContent('retired');
    expect(values).toEqual({ first: 'saved', added: 'keep', retired: 'preserve' });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('restores declared external options by omission, keeping connections, unknown values and other engine settings', async () => {
    const provider = 'custom.defaults';
    const options = [
      schemaOption({ key: 'workers', flag: '--workers', group: 'memory', target: 'launch', kind: { type: 'integer' }, runtime_default: '4' }),
      schemaOption({ key: 'cache', flag: '--cache', group: 'memory', target: 'launch', kind: { type: 'toggle' } }),
      schemaOption({ key: 'label', flag: '--label', group: 'other', target: 'launch', kind: { type: 'text' } }),
      { ...schemaOption({ key: 'model-binding', flag: '--model', group: 'connection', target: 'launch', kind: { type: 'path' } }), managed: 'model' as const },
      { ...schemaOption({ key: 'other-scope', flag: '--other', group: 'other', target: 'launch', kind: { type: 'text' } }), scope: ['other'] },
      { ...schemaOption({ key: 'input', flag: '', group: 'other', target: 'launch', kind: { type: 'path' } }), position: 0 },
      schemaOption({ key: 'temperature', flag: '--temperature', group: 'other', target: 'request', kind: { type: 'number' } }),
    ];
    vi.mocked(api.providerCatalog).mockResolvedValue([]);
    vi.mocked(api.providerRuntimeOptions).mockResolvedValue([]);
    vi.mocked(api.providerOptionSchema).mockResolvedValue(effectiveSchema([], options));
    vi.mocked(api.providerOptionIssues).mockResolvedValue([]);
    const onChange = vi.fn();
    const values = { workers: 0, cache: false, temperature: 0.7, input: 'synthetic/input', label: { occurrences: [['a'], ['b']] }, 'model-binding': 'synthetic/model', 'other-scope': 'keep', retired: 'retain',
      [ORDER_KEY]: { version: 1, occurrences: [{ key: 'label' }, { key: 'workers' }, { key: 'other-scope' }, { key: 'label' }, { key: 'retired' }] } };
    render(<I18nProvider initialLocale="en"><ProviderOptions collapseTools cfg={{ ...testConfig, active_provider: provider, active_runtime: 'build',
      provider_options: { [provider]: values, 'llama.cpp': { unchanged: 12 } } }} disabled={false} onChange={onChange} onInvalid={vi.fn()} /></I18nProvider>);
    const reset = await screen.findByRole('button', { name: 'Reset options to defaults' });
    await waitFor(() => expect(reset).toBeEnabled());
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search options' }), { target: { value: 'workers' } });
    fireEvent.click(reset);
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ provider_options: {
      [provider]: { 'model-binding': 'synthetic/model', 'other-scope': 'keep', input: 'synthetic/input', retired: 'retain',
        [ORDER_KEY]: { version: 1, occurrences: [{ key: 'other-scope' }, { key: 'retired' }] } }, 'llama.cpp': { unchanged: 12 },
    } });
    expect(values.workers).toBe(0); expect(values.cache).toBe(false);
  });
  it('discards an invalid local numeric draft when restoring inherited defaults', async () => {
    const provider = 'custom.defaults';
    vi.mocked(api.providerCatalog).mockResolvedValue([]);
    vi.mocked(api.providerRuntimeOptions).mockResolvedValue([]);
    vi.mocked(api.providerOptionSchema).mockResolvedValue(effectiveSchema([], [schemaOption({ key: 'workers', flag: '--workers', group: 'other', target: 'launch', kind: { type: 'integer' }, runtime_default: '4' })]));
    vi.mocked(api.providerOptionIssues).mockResolvedValue([]);
    const onInvalid = vi.fn();
    function Draft() {
      const [cfg, setCfg] = useState<api.AppConfig>({ ...testConfig, active_provider: provider, active_runtime: 'build' });
      return <ProviderOptions collapseTools cfg={cfg} disabled={false} onChange={patch => setCfg(current => ({ ...current, ...patch }))} onInvalid={onInvalid} />;
    }
    render(<I18nProvider initialLocale="en"><Draft /></I18nProvider>);
    const reset = await screen.findByRole('button', { name: 'Reset options to defaults' });
    await waitFor(() => expect(reset).toBeEnabled());
    fireEvent.change(screen.getByLabelText(/^--workers/), { target: { value: 'invalid' } });
    expect(screen.getByLabelText(/^--workers/)).toHaveAttribute('aria-invalid', 'true');
    fireEvent.click(reset);
    await waitFor(() => expect(screen.getByLabelText(/^--workers/)).toHaveValue(''));
    expect(screen.getByLabelText(/^--workers/)).not.toHaveAttribute('aria-invalid', 'true');
    expect(onInvalid).toHaveBeenCalledWith('schema:workers', false);
    expect(screen.getByText('Options restored to the engine’s defaults. Save the profile to keep this change.')).toHaveAttribute('role', 'status');
  });
  it.each(['stale', 'unchecked'] as const)('does not reset options using a %s runtime schema', async help_state => {
    vi.mocked(api.providerCatalog).mockResolvedValue([]);
    vi.mocked(api.providerRuntimeOptions).mockResolvedValue([]);
    vi.mocked(api.providerOptionSchema).mockResolvedValue(effectiveSchema([], [], { help_state }));
    vi.mocked(api.providerOptionIssues).mockResolvedValue([]);
    const onChecking = vi.fn(); const onChange = vi.fn();
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={{ ...testConfig, active_provider: 'custom.defaults', active_runtime: 'build' }} disabled={false} onChange={onChange} onInvalid={vi.fn()} onChecking={onChecking} /></I18nProvider>);
    await waitFor(() => expect(onChecking).toHaveBeenLastCalledWith(false));
    const reset = screen.getByRole('button', { name: 'Reset options to defaults' });
    expect(reset).toBeDisabled(); fireEvent.click(reset);
    expect(onChange).not.toHaveBeenCalled();
  });
  it('retains an unrecognized saved order record and asks for review before resetting', async () => {
    const provider = 'custom.defaults';
    vi.mocked(api.providerCatalog).mockResolvedValue([]);
    vi.mocked(api.providerRuntimeOptions).mockResolvedValue([]);
    vi.mocked(api.providerOptionSchema).mockResolvedValue(effectiveSchema([], [schemaOption({ key: 'workers', flag: '--workers', group: 'other', target: 'launch', kind: { type: 'integer' } })]));
    vi.mocked(api.providerOptionIssues).mockResolvedValue([]);
    const onChange = vi.fn();
    const values = { workers: 2, [ORDER_KEY]: { version: 2, occurrences: [{ key: 'workers' }] } };
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={{ ...testConfig, active_provider: provider, active_runtime: 'build', provider_options: { [provider]: values } }} disabled={false} onChange={onChange} onInvalid={vi.fn()} /></I18nProvider>);
    const reset = await screen.findByRole('button', { name: 'Reset options to defaults' });
    await waitFor(() => expect(reset).toBeEnabled()); fireEvent.click(reset);
    expect(await screen.findByText('Check the saved option order, then try resetting again.')).toBeVisible();
    expect(onChange).not.toHaveBeenCalled();
    expect(values).toEqual({ workers: 2, [ORDER_KEY]: { version: 2, occurrences: [{ key: 'workers' }] } });
  });
  // Allow CPU time for rendering and validating this full 70-field schema.
  // The unrelated inventory remains unresolved and readiness must still settle
  // after the explicitly advanced 150ms debounce below.
  it('shows every external option without preview or waiting for the unrelated runtime inventory', { timeout: 10_000 }, async () => {
    const provider = 'custom.discovered';
    const options = Array.from({ length: 70 }, (_, index) => schemaOption({ key: `fresh-${index}`, flag: `--fresh-${index}`, target: 'launch', group: 'engine-specific', kind: { type: 'integer' } }));
    options.push({ ...schemaOption({ key: 'owned-model', flag: '--owned-model', target: 'launch', group: 'engine-specific', kind: { type: 'path' } }), managed: 'model' });
    vi.mocked(api.providerOptionSchema).mockResolvedValueOnce(effectiveSchema([], options));
    vi.mocked(api.providerRuntimes).mockReturnValue(new Promise(() => undefined));
    vi.mocked(api.providerRuntimeOptions).mockResolvedValue([]);
    const preview = vi.spyOn(api, 'providerCommandPreview').mockResolvedValue({ argv: [] });
    const onChecking = vi.fn();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let rendered: ReturnType<typeof render> | undefined;
    try {
      // Flush the schema responses together, then drive the real validation
      // debounce explicitly. The unrelated inventory remains unresolved.
      await act(async () => {
        rendered = render(<I18nProvider initialLocale="en"><ProviderOptions collapseTools cfg={{ ...testConfig, active_provider: provider, active_runtime: 'installed-one' }} disabled={false} onChange={vi.fn()} onInvalid={vi.fn()} onChecking={onChecking} /></I18nProvider>);
      });
      const container = rendered!.container;
      const expectedNames = Array.from({ length: 70 }, (_, index) => `--fresh-${index}`);
      expect(container.querySelector('input[name="--fresh-69"]')).toBeInTheDocument();
      const externalLabels = Array.from(container.querySelectorAll<HTMLLabelElement>('label[for]'))
        .filter(label => label.textContent?.trim().startsWith('--fresh-'));
      const externalControls = externalLabels.map(label => label.control);
      expect(externalLabels).toHaveLength(70);
      expect(externalControls.every(control => control instanceof HTMLInputElement)).toBe(true);
      expect(externalControls.map(control => control instanceof HTMLInputElement ? control.name : '')).toEqual(expectedNames);
      expect(externalLabels.map(label => label.textContent?.trim().split(/\s+/, 1)[0])).toEqual(expectedNames);
      const externalOptions = externalControls as HTMLInputElement[];
      expect(externalOptions).toHaveLength(70);
      expect(externalOptions[69]).toBeInTheDocument();
      expect(externalOptions[69]).toHaveAccessibleName(/^--fresh-69/);
      expect(container).not.toHaveTextContent('Show more options');
      expect(container.querySelector('button[aria-label^="Show more options"], button[title^="Show more options"]')).toBeNull();
      const tools = screen.getByText('Command and help tools').closest('details')!;
      // Pasting and previewing a command stay in view; the rest stays collapsed.
      const previewButton = screen.getByRole('button', { name: 'Command preview' });
      expect(previewButton.closest('details')).toBeNull();
      expect(previewButton).toBeVisible();
      expect(within(tools).getByRole('region', { name: 'App-managed arguments', hidden: true })).not.toBeVisible();
      expect(tools).not.toHaveAttribute('open');
      expect(preview).not.toHaveBeenCalled();
      expect(onChecking).toHaveBeenLastCalledWith(true);
      await act(async () => { vi.advanceTimersByTime(150); });
      expect(onChecking).toHaveBeenLastCalledWith(false);
      fireEvent.click(screen.getByText('Command and help tools'));
      expect(tools).toHaveAttribute('open');
      expect(within(tools).getByRole('region', { name: 'App-managed arguments', hidden: true })).toBeVisible();
      await act(async () => { fireEvent.click(previewButton); });
      expect(preview).toHaveBeenCalledTimes(1);
    } finally {
      rendered?.unmount();
      vi.useRealTimers();
    }
  });
  it('renders an installed native build option through the same schema and retains other engine values', async () => {
    const extra = schemaOption({ key: 'fresh-native', flag: '--fresh-native', target: 'launch', group: 'runtime', kind: { type: 'integer' } });
    vi.mocked(api.providerOptionSchema).mockResolvedValueOnce(effectiveSchema([], [extra]));
    const onChange = vi.fn();
    const native = { ...testConfig, active_provider: 'llama.cpp' as const, active_backend: 'cpu', active_build: 'b1', provider_options: { vllm: { temperature: 0.5 } } };
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={native} disabled={false} onChange={onChange} onInvalid={vi.fn()} /></I18nProvider>);
    const field = await screen.findByLabelText(/^--fresh-native/);
    fireEvent.change(field, { target: { value: '0' } });
    expect(onChange).toHaveBeenLastCalledWith({ provider_options: { vllm: { temperature: 0.5 }, 'llama.cpp': { 'fresh-native': 0 } } });
    expect(api.providerOptionSchema).toHaveBeenCalledWith(native);
  });
  it('keeps saved options intact while their runtime schema is being checked', async () => {
    let resolveSchema!: (options: api.ProviderOption[]) => void;
    vi.mocked(api.providerRuntimeOptions).mockReturnValueOnce(new Promise(resolve => { resolveSchema = resolve; }));
    const onInvalid = vi.fn(); const onChecking = vi.fn(); const onChange = vi.fn();
    const view = render(<I18nProvider initialLocale="en"><ProviderOptions cfg={{ ...testConfig, active_provider: 'vllm', active_runtime: 'synthetic', provider_options: { vllm: { max_model_len: 8192 } } }} disabled={false} onChange={onChange} onInvalid={onInvalid} onChecking={onChecking} /></I18nProvider>);
    expect(onChecking).toHaveBeenCalledWith(true);
    expect(screen.queryByRole('button', { name: 'Clear value' })).not.toBeInTheDocument();
    expect(onInvalid).not.toHaveBeenCalledWith('provider-options', true);
    await act(async () => { resolveSchema([{ key: 'max_model_len', flag: '--max-model-len', target: 'launch', group: 'context', kind: { type: 'integer' } }]); });
    await waitFor(() => expect(onChecking).toHaveBeenLastCalledWith(false));
    expect(screen.getByLabelText(/^--max-model-len/)).toHaveValue('8192');
    expect(onChange).not.toHaveBeenCalled();
    view.unmount();
    expect(onChecking).toHaveBeenLastCalledWith(false);
  });

  it('blocks a failed runtime schema check without offering to reset unchecked options', async () => {
    vi.mocked(api.providerRuntimeOptions).mockRejectedValueOnce(new Error('Synthetic schema probe failed'));
    const onInvalid = vi.fn(); const onChecking = vi.fn();
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={{ ...testConfig, active_provider: 'vllm', active_runtime: 'synthetic', provider_options: { vllm: { max_model_len: 8192 } } }} disabled={false} onChange={vi.fn()} onInvalid={onInvalid} onChecking={onChecking} /></I18nProvider>);
    expect(await screen.findByText(/Synthetic schema probe failed/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Clear value' })).not.toBeInTheDocument();
    await waitFor(() => expect(onInvalid).toHaveBeenCalledWith('provider-options', true));
  });

  it('still reports an option absent from a successfully loaded runtime schema', async () => {
    const onInvalid = vi.fn();
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={{ ...testConfig, active_provider: 'vllm', active_runtime: 'synthetic', provider_options: { vllm: { unsupported_option: 3 } } }} disabled={false} onChange={vi.fn()} onInvalid={onInvalid} onChecking={vi.fn()} /></I18nProvider>);
    expect(await screen.findByText('unsupported_option')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Clear value' })).toBeEnabled();
    await waitFor(() => expect(onInvalid).toHaveBeenCalledWith('provider-options', true));
  });

  it('keeps a failed schema check blocked when an option value triggers validation again', async () => {
    vi.mocked(api.providerRuntimeOptions).mockRejectedValueOnce(new Error('Synthetic schema probe failed'));
    const onInvalid = vi.fn(); const onChecking = vi.fn();
    const config = { ...testConfig, active_provider: 'vllm' as const, active_runtime: 'synthetic', provider_options: { vllm: { max_model_len: 8192 } } };
    const view = (cfg: api.AppConfig) => <I18nProvider initialLocale="en"><ProviderOptions cfg={cfg} disabled={false} onChange={vi.fn()} onInvalid={onInvalid} onChecking={onChecking} /></I18nProvider>;
    const rendered = render(view(config));
    expect(await screen.findByText(/Synthetic schema probe failed/)).toBeVisible();
    await waitFor(() => expect(onChecking).toHaveBeenLastCalledWith(false));
    const calls = vi.mocked(api.providerOptionIssues).mock.calls.length;
    rendered.rerender(view({ ...config, provider_options: { vllm: { max_model_len: 4096 } } }));
    await waitFor(() => expect(api.providerOptionIssues).toHaveBeenCalledTimes(calls + 1));
    await waitFor(() => expect(onChecking).toHaveBeenLastCalledWith(false));
    expect(screen.getByText(/Synthetic schema probe failed/)).toBeVisible();
    expect(onInvalid).toHaveBeenLastCalledWith('provider-options', true);
    expect(screen.queryByRole('button', { name: 'Clear value' })).not.toBeInTheDocument();
  });

  it('shows category-specific engine options and preserves values in other categories', async () => {
    vi.mocked(api.providerCatalog).mockResolvedValue([{ id: 'vllm', engine: 'vllm', server: 'vllm', availability: { supported: true, detail: '' }, options: [
      { key: 'max_model_len', flag: '--max-model-len', target: 'launch', group: 'context', kind: { type: 'integer' } },
      { key: 'temperature', target: 'request', group: 'sampling', kind: { type: 'number' } },
    ] }]);
    vi.mocked(api.providerRuntimes).mockResolvedValue([]);
    const onChange = vi.fn(); const onInvalid = vi.fn();
    const config = { ...testConfig, active_provider: 'vllm' as const, active_runtime: '', provider_options: { vllm: { max_model_len: 8192, temperature: 0.2 } } };
    const view = (section: string) => <I18nProvider initialLocale="en"><ProviderOptions cfg={config} section={section} disabled={false} onChange={onChange} onInvalid={onInvalid} /></I18nProvider>;
    const rendered = render(view('sampling'));
    const temperature = await screen.findByLabelText(/^temperature/);
    expect(screen.queryByLabelText(/^--max-model-len/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/^extra_args/)).not.toBeInTheDocument();
    fireEvent.change(temperature, { target: { value: '0.5' } });
    expect(onChange).toHaveBeenLastCalledWith({ provider_options: { vllm: { max_model_len: 8192, temperature: 0.5 } } });
    rendered.rerender(view('tuning'));
    expect(await screen.findByLabelText(/^--max-model-len/)).toBeVisible();
    expect(screen.queryByLabelText(/^temperature/)).not.toBeInTheDocument();
  });
  beforeEach(() => {
    vi.mocked(api.providerCatalog).mockResolvedValue([{ id: 'vllm', engine: 'vllm', server: 'vllm', availability: { supported: true, detail: '' }, options: [
      { key: 'max_model_len', flag: '--max-model-len', target: 'launch', group: 'context', kind: { type: 'integer', min: 1, max: 10000 } },
      { key: 'temperature', target: 'request', group: 'sampling', kind: { type: 'number', min: 0, max: 100 } },
    ] }]);
    vi.mocked(api.providerRuntimes).mockResolvedValue([{ provider: 'vllm', id: 'synthetic', engine: 'vllm', server: 'vllm', accelerator: 'cuda', installation: 'external', location: 'runtime', available: true, problems: [], server_flags: [] }]);
    vi.mocked(api.providerOptionIssues).mockResolvedValue([]);
    vi.mocked(api.providerRuntimeOptions).mockImplementation(async () => defined((await api.providerCatalog())[0]).options);
  });
  function mount(values: Record<string, unknown> = {}) {
    const onChange = vi.fn(); const onInvalid = vi.fn();
    const view = render(<I18nProvider initialLocale="en"><ProviderOptions cfg={{ ...testConfig, active_provider: 'vllm', active_runtime: 'synthetic', provider_options: { vllm: values } }} disabled={false} onChange={onChange} onInvalid={onInvalid} /></I18nProvider>);
    return { ...view, onChange, onInvalid };
  }
  it('shows supported request options and hides unsupported launch and adapter bindings', async () => {
    mount({ trust_remote_code: false });
    expect(await screen.findByLabelText(/^temperature/)).toBeVisible();
    expect(screen.queryByLabelText(/^--max-model-len/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/^lora_adapters/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/^request_lora/)).not.toBeInTheDocument();
    expect(screen.queryByText('trust_remote_code')).not.toBeInTheDocument();
  });
  it('keeps saved unsupported bindings editable and clears them without losing other engine values', async () => {
    const { onChange } = mount({ max_model_len: 8192, lora_adapters: [], request_lora: 'adapter', temperature: 0.2 });
    const field = await screen.findByLabelText(/^--max-model-len/);
    expect(screen.getByLabelText(/^lora_adapters/)).toBeVisible();
    fireEvent.change(field, { target: { value: '' } });
    expect(onChange).toHaveBeenLastCalledWith({ provider_options: { vllm: { lora_adapters: [], request_lora: 'adapter', temperature: 0.2 } } });
  });
  it('explains invalid JSON locally, blocks applying it, and releases validation on unmount', async () => {
    const { onChange, onInvalid, unmount } = mount();
    const field = await screen.findByLabelText(/^extra_args/);
    fireEvent.change(field, { target: { value: '[' } });
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(field).toHaveAccessibleDescription('Check the option format and allowed range.');
    expect(onChange).not.toHaveBeenCalled();
    await waitFor(() => expect(onInvalid).toHaveBeenCalledWith('provider:extra_args', true));
    unmount();
    expect(onInvalid).toHaveBeenCalledWith('provider:extra_args', false);
  });
  it('uses the selected Metal option schema even when the generic vLLM flag exists', async () => {
    vi.mocked(api.providerRuntimes).mockResolvedValue([{ provider: 'vllm', id: 'synthetic', engine: 'vllm', server: 'vllm',
      accelerator: 'metal', variant: 'vllm-metal', plugin_version: '0.30.0', installation: 'external', location: 'runtime',
      available: true, problems: [], server_flags: ['--tensor-parallel-size', '--kv-cache-dtype'] }]);
    vi.mocked(api.providerRuntimeOptions).mockResolvedValue([
      { key: 'kv_cache_dtype', flag: '--kv-cache-dtype', target: 'launch', group: 'memory', kind: { type: 'choice', choices: ['auto'] } },
    ]);
    mount({ max_model_len: 8192 });
    const cache = await screen.findByLabelText(/^--kv-cache-dtype/);
    fireEvent.click(cache);
    expect(screen.getByRole('option', { name: 'auto' })).toBeVisible();
    expect(screen.queryByRole('option', { name: 'fp8' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/^--tensor-parallel-size/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/^--max-model-len/)).not.toBeInTheDocument();
    expect(screen.getByText('max_model_len')).toBeVisible();
    expect(api.providerRuntimeOptions).toHaveBeenCalledWith('vllm', 'synthetic');
  });

  function telemetryControls(flags = ['--enable-prompt-tokens-details', '--enable-per-request-metrics'], accelerator = 'metal') {
    vi.mocked(api.providerRuntimes).mockResolvedValue([{ provider: 'vllm', id: 'synthetic', engine: 'vllm', server: 'vllm',
      accelerator, ...(accelerator === 'metal' ? { variant: 'vllm-metal' } : {}), installation: 'external', location: 'runtime', available: true,
      problems: [], server_flags: flags }]);
    vi.mocked(api.providerRuntimeOptions).mockResolvedValue([
      { key: 'enable_prompt_tokens_details', flag: '--enable-prompt-tokens-details', target: 'launch', group: 'metrics', kind: { type: 'flag' }, runtime_default: 'false' },
      { key: 'enable_per_request_metrics', flag: '--enable-per-request-metrics', target: 'launch', group: 'metrics', kind: { type: 'flag' }, runtime_default: 'false' },
    ]);
  }

  it('shows automatic supported telemetry without saving implicit values and allows an explicit opt-out', async () => {
    telemetryControls();
    const { onChange } = mount({ temperature: 0.2 });
    const details = await screen.findByLabelText('--enable-prompt-tokens-details');
    expect(screen.getAllByText(providerTelemetryCopy.en.hint)).toHaveLength(2);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(details);
    expect(screen.getByRole('option', { name: providerTelemetryCopy.en.automatic })).toBeVisible();
    fireEvent.click(screen.getByRole('option', { name: 'false' }));
    expect(onChange).toHaveBeenLastCalledWith({ provider_options: { vllm: { temperature: 0.2, enable_prompt_tokens_details: false } } });
  });

  it('keeps per-request telemetry at the runtime default when engine stats are explicitly disabled', async () => {
    telemetryControls();
    mount({ extra_args: ['--disable_log_stats'] });
    const metrics = await screen.findByLabelText('--enable-per-request-metrics');
    expect(screen.getAllByText(providerTelemetryCopy.en.hint)).toHaveLength(1);
    fireEvent.click(metrics);
    expect(screen.getByRole('option', { name: 'Runtime default' })).toBeVisible();
    expect(screen.queryByRole('option', { name: providerTelemetryCopy.en.automatic })).not.toBeInTheDocument();
  });

  it.each([
    ['--enable-per-request-metrics', '--no-enable-per-request-metrics'],
    ['--enable-per-request-metrics', '--no_enable_per_request_metrics'],
    ['--enable-prompt-tokens-details', '--no-enable-prompt-tokens-details'],
    ['--enable-prompt-tokens-details', '--no_enable_prompt_tokens_details'],
  ])('keeps %s truthful when a standard runtime opts out with raw %s', async (flag, raw) => {
    telemetryControls(['--enable-prompt-tokens-details', '--enable-per-request-metrics', raw.replace(/_/g, '-')], 'cuda');
    const { onChange } = mount({ extra_args: [raw] });
    const metrics = await screen.findByLabelText(flag);
    expect(screen.getAllByText(providerTelemetryCopy.en.hint)).toHaveLength(1);
    fireEvent.click(metrics);
    expect(screen.getByRole('option', { name: 'Runtime default' })).toBeVisible();
    expect(screen.queryByRole('option', { name: providerTelemetryCopy.en.automatic })).not.toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('does not promise automatic telemetry when the selected runtime has not reported the flags', async () => {
    telemetryControls([]);
    mount({ enable_per_request_metrics: false });
    const metrics = await screen.findByLabelText('--enable-per-request-metrics');
    expect(screen.queryByText(providerTelemetryCopy.en.hint)).not.toBeInTheDocument();
    fireEvent.click(metrics);
    expect(screen.getByRole('option', { name: 'Runtime default' })).toBeVisible();
  });
});

describe('custom engine before a runtime is chosen (U1)', () => {
  it('asks for a runtime instead of validating an empty runtime id, then validates once one is chosen', async () => {
    vi.mocked(api.providerCatalog).mockResolvedValue([{ id: 'custom.synthetic', engine: 'Synthetic engine', server: 'synthetic', availability: { supported: true, detail: '' }, options: [] }]);
    vi.mocked(api.providerRuntimes).mockResolvedValue([]);
    vi.mocked(api.providerOptionIssues).mockReset();
    // What the native check answers for an empty id; the panel must never ask it.
    vi.mocked(api.providerOptionIssues).mockRejectedValue('invalid runtime id: ');
    const onInvalid = vi.fn(); const onChecking = vi.fn();
    const config = { ...testConfig, active_provider: 'custom.synthetic' as const, active_runtime: '' };
    const view = (cfg: api.AppConfig) => <I18nProvider initialLocale="en"><ProviderOptions cfg={cfg} disabled={false} onChange={vi.fn()} onInvalid={onInvalid} onChecking={onChecking} /></I18nProvider>;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let rendered: RenderResult | undefined;
    try {
      await act(async () => { rendered = render(view(config)); });
      expect(screen.getByText('Choose a runtime')).toBeVisible();
      expect(onChecking).toHaveBeenLastCalledWith(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(screen.queryByText(/invalid runtime id/)).not.toBeInTheDocument();
      expect(api.providerOptionIssues).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: 'Command preview' })).toBeDisabled();

      vi.mocked(api.providerOptionIssues).mockResolvedValue([]);
      vi.mocked(api.providerRuntimeOptions).mockResolvedValue([]);
      await act(async () => {
        rendered!.rerender(view({ ...config, active_runtime: 'syn-1' }));
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(150); });
      expect(api.providerOptionIssues).toHaveBeenCalledOnce();
      expect(defined(vi.mocked(api.providerOptionIssues).mock.calls[0])[0]).toMatchObject({ active_provider: 'custom.synthetic', active_runtime: 'syn-1' });
      expect(screen.getByRole('button', { name: 'Command preview' })).toBeEnabled();
    } finally {
      rendered?.unmount();
      vi.useRealTimers();
    }
  });
});

describe('registered engine options from accepted help (G04)', () => {
  const fresh = { ...schemaOption({ key: 'fresh_pair', flag: '--fresh-pair', target: 'launch', group: 'options', kind: { type: 'text' } }),
    kind: { value: null, certainty: 'unknown' as const }, arity: { value: { min: 2, max: 2 }, certainty: 'verified' as const, source: { kind: 'help', document: 'stdout', start_line: 1, end_line: 1 } } };
  const config = { ...testConfig, active_provider: 'custom.synthetic' as const, active_runtime: 'syn-1' };
  beforeEach(() => {
    vi.mocked(api.providerCatalog).mockResolvedValue([{ id: 'custom.synthetic', engine: 'Synthetic', server: 'synthetic', availability: { supported: true, detail: '' }, options: [] }]);
    vi.mocked(api.providerRuntimes).mockResolvedValue([]);
    vi.mocked(api.providerOptionIssues).mockResolvedValue([]);
    vi.mocked(api.providerRuntimeOptions).mockResolvedValue([{ key: 'workers', flag: '--workers', target: 'launch', group: 'runtime', kind: { type: 'integer', min: 1, max: 8 } }]);
  });

  it('discards an imported command that finishes after a different runtime is selected', async () => {
    let finish!: (value: api.ImportedPlan) => void;
    const imported = vi.spyOn(api, 'runtimeHelpImport').mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const onChange = vi.fn();
    const view = (cfg: api.AppConfig) => <I18nProvider initialLocale="en"><ProviderOptions cfg={cfg} disabled={false} onChange={onChange} onInvalid={vi.fn()} /></I18nProvider>;
    const rendered = render(view(config));
    await screen.findByLabelText(/^--workers/);
    fireEvent.change(screen.getByRole('textbox', { name: 'Import command' }), { target: { value: '--workers 4' } });
    fireEvent.click(screen.getByRole('combobox', { name: 'Command syntax' }));
    fireEvent.click(screen.getByRole('option', { name: 'POSIX argument quoting' }));
    fireEvent.click(screen.getByRole('button', { name: 'Import command' }));
    rendered.rerender(view({ ...config, active_runtime: 'syn-2' }));
    await act(async () => { finish({ plan: [{ key: 'workers', values: [4] }], managed: [], unrecognized: [] }); });
    expect(onChange).not.toHaveBeenCalled();
    imported.mockRestore();
  });

  it('requires explicit command syntax and passes Windows paths to the common import without guessing', async () => {
    const path = String.raw`C:\한글 dir\x.jinja`;
    const option = schemaOption({ key: 'template', flag: '--template', target: 'launch', group: 'options', kind: { type: 'path' } });
    vi.mocked(api.providerOptionSchema).mockResolvedValueOnce(effectiveSchema([], [option]));
    const imported = vi.spyOn(api, 'runtimeHelpImport').mockResolvedValue({ plan: [{ key: 'template', values: [path] }], managed: [], unrecognized: [] });
    const onChange = vi.fn();
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={config} disabled={false} onChange={onChange} onInvalid={vi.fn()} /></I18nProvider>);
    await screen.findByLabelText(/^--template/);
    const text = `--template "${path}"`;
    // Quoting starts at this host's rules (POSIX here), so a paste is importable at once.
    expect(screen.getByRole('combobox', { name: 'Command syntax' })).toHaveTextContent('POSIX argument quoting');
    expect(screen.getByRole('button', { name: 'Import command' })).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Import command' }), { target: { value: text } });
    expect(screen.getByRole('button', { name: 'Import command' })).toBeEnabled();
    expect(imported).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('combobox', { name: 'Command syntax' }));
    fireEvent.click(screen.getByRole('option', { name: 'Windows argument quoting' }));
    fireEvent.click(screen.getByRole('button', { name: 'Import command' }));
    await waitFor(() => expect(imported).toHaveBeenCalledWith(expect.any(Object), [], text, 'windows', undefined));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(match.objectContaining({ provider_options: match.objectContaining({ 'custom.synthetic': match.objectContaining({ template: path }) }) })));
    imported.mockRestore();
  });

  it('imports through the registered entry and saves the positional layout as one confirmation', async () => {
    const output: api.OptionSchemaDefinition = { ...schemaOption({ key: 'output', target: 'launch', group: 'options', kind: { type: 'text' } }), position: 0, managed: 'discovery' };
    const entry: api.CommandEntry = { version: 1, program: '/opt/python', prefix: ['-I', 'engine.py'], positional_bindings: [] };
    vi.mocked(api.providerOptionSchema).mockResolvedValueOnce(effectiveSchema([], [output], { entry }));
    const imported = vi.spyOn(api, 'runtimeHelpImport').mockResolvedValue({ plan: [], managed: [], unrecognized: [] });
    const confirm = vi.spyOn(api, 'runtimeHelpConfirmSyntax').mockReturnValue(new Promise(() => undefined));
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={config} disabled={false} onChange={vi.fn()} onInvalid={vi.fn()} /></I18nProvider>);
    await screen.findByRole('heading', { name: 'Positional layout' });
    const text = '/opt/python -I engine.py out.txt';
    fireEvent.change(screen.getByRole('textbox', { name: 'Import command' }), { target: { value: text } });
    fireEvent.click(screen.getByRole('combobox', { name: 'Command syntax' }));
    fireEvent.click(screen.getByRole('option', { name: 'POSIX argument quoting' }));
    fireEvent.click(screen.getByRole('button', { name: 'Import command' }));
    await waitFor(() => expect(imported).toHaveBeenCalledWith(expect.any(Object), [], text, 'posix', entry));
    fireEvent.click(screen.getByRole('combobox', { name: 'output Positional layout' }));
    fireEvent.click(screen.getByRole('option', { name: 'You supply it' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save positional layout' }));
    expect(confirm).toHaveBeenCalledWith(expect.any(Object), 'a'.repeat(64), { output: { positional: { role: 'user' } } });
    imported.mockRestore();
    confirm.mockRestore();
  });

  it('lists app-managed arguments once with what sets each, apart from the editable options', async () => {
    const managed = (key: string, flags: string[], binding: NonNullable<api.OptionSchemaDefinition['managed']>): api.OptionSchemaDefinition =>
      ({ ...schemaOption({ key, target: 'launch', group: 'options', kind: { type: 'text' } }), spellings: flags.map(flag => ({ flag })), managed: binding });
    const output: api.OptionSchemaDefinition = { ...schemaOption({ key: 'output', target: 'launch', group: 'options', kind: { type: 'text' } }), position: 0, managed: 'discovery' };
    vi.mocked(api.providerOptionSchema).mockResolvedValueOnce(effectiveSchema([], [
      managed('port', ['--port', '-p'], 'port'),
      managed('help', ['--help'], 'discovery'),
      output,
      schemaOption({ key: 'threads', flag: '--threads', target: 'launch', group: 'options', kind: { type: 'integer' } }),
    ]));
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={config} disabled={false} onChange={vi.fn()} onInvalid={vi.fn()} /></I18nProvider>);
    const list = await screen.findByRole('region', { name: 'App-managed arguments' });
    expect(within(list).getByText('--port, -p').closest('div')).toHaveTextContent(runtimeOptionsCopy.en.managedPort);
    expect(within(list).getByText('--help').closest('div')).toHaveTextContent(runtimeOptionsCopy.en.managedLaunch);
    expect(screen.getAllByText('--port, -p')).toHaveLength(1);
    expect(screen.getAllByText('--help')).toHaveLength(1);
    expect(screen.getByLabelText(/^--threads/)).toBeEnabled();
    // An unmapped positional still needs a role, so it stays with the options.
    expect(within(list).queryByText('output')).toBeNull();
    expect(screen.getByText(runtimeOptionsCopy.en.managedPositional)).toBeVisible();
  });

  it('discards an import result after the quoting rules change', async () => {
    let finish!: (value: api.ImportedPlan) => void;
    const imported = vi.spyOn(api, 'runtimeHelpImport').mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const onChange = vi.fn();
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={config} disabled={false} onChange={onChange} onInvalid={vi.fn()} /></I18nProvider>);
    await screen.findByLabelText(/^--workers/);
    fireEvent.change(screen.getByRole('textbox', { name: 'Import command' }), { target: { value: '--workers 4' } });
    fireEvent.click(screen.getByRole('combobox', { name: 'Command syntax' }));
    fireEvent.click(screen.getByRole('option', { name: 'Windows argument quoting' }));
    fireEvent.click(screen.getByRole('button', { name: 'Import command' }));
    fireEvent.click(screen.getByRole('combobox', { name: 'Command syntax' }));
    fireEvent.click(screen.getByRole('option', { name: 'POSIX argument quoting' }));
    await act(async () => { finish({ plan: [{ key: 'workers', values: [4] }], managed: [], unrecognized: [] }); });
    expect(onChange).not.toHaveBeenCalled();
    imported.mockRestore();
  });

  it('masks newly pasted schema-sensitive managed values in import review without changing the input', async () => {
    const secret = 'synthetic-amber-4972';
    const option = schemaOption({ key: 'amber', flag: '--amber', target: 'launch', group: 'options', kind: { type: 'text' } });
    option.sensitive = { value: true, certainty: 'verified' };
    option.managed = 'entry_point';
    vi.mocked(api.providerOptionSchema).mockResolvedValueOnce(effectiveSchema([], [option]));
    const imported = vi.spyOn(api, 'runtimeHelpImport').mockResolvedValue({ plan: [], managed: ['--amber', secret], unrecognized: [`--unknown=${secret}`] });
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={config} disabled={false} onChange={vi.fn()} onInvalid={vi.fn()} /></I18nProvider>);
    await screen.findByText('--amber', { exact: true });
    const text = `--amber ${secret} --unknown=${secret}`;
    const input = screen.getByRole('textbox', { name: 'Import command' });
    fireEvent.change(input, { target: { value: text } });
    fireEvent.click(screen.getByRole('combobox', { name: 'Command syntax' }));
    fireEvent.click(screen.getByRole('option', { name: 'POSIX argument quoting' }));
    fireEvent.click(screen.getByRole('button', { name: 'Import command' }));
    const review = await screen.findByText(/--unknown=•••/);
    expect(review).not.toHaveTextContent(secret);
    expect(review).toHaveTextContent('•••');
    expect(input).toHaveValue(text);
    imported.mockRestore();
  });

  it('masks both previous and incoming sensitive values while preserving the imported value', async () => {
    const previous = 'synthetic-amber-before';
    const incoming = 'synthetic-amber-after';
    const option = schemaOption({ key: 'amber', flag: '--amber', target: 'launch', group: 'options', kind: { type: 'text' } });
    option.sensitive = { value: true, certainty: 'verified' };
    vi.mocked(api.providerOptionSchema).mockResolvedValueOnce(effectiveSchema([], [option]));
    const imported = vi.spyOn(api, 'runtimeHelpImport').mockResolvedValue({ plan: [{ key: 'amber', values: [incoming] }], managed: [], unrecognized: [`--unknown=${previous}`, `--unknown=${incoming}`] });
    const onChange = vi.fn();
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={{ ...config, provider_options: { 'custom.synthetic': { amber: previous } } }} disabled={false} onChange={onChange} onInvalid={vi.fn()} /></I18nProvider>);
    await screen.findByLabelText(/^--amber/);
    fireEvent.change(screen.getByRole('textbox', { name: 'Import command' }), { target: { value: `--amber ${incoming}` } });
    fireEvent.click(screen.getByRole('combobox', { name: 'Command syntax' }));
    fireEvent.click(screen.getByRole('option', { name: 'POSIX argument quoting' }));
    fireEvent.click(screen.getByRole('button', { name: 'Import command' }));
    const review = await screen.findByText(/--unknown=•••/);
    expect(review).not.toHaveTextContent(previous);
    expect(review).not.toHaveTextContent(incoming);
    expect(onChange).toHaveBeenCalledWith(match.objectContaining({ provider_options: match.objectContaining({ 'custom.synthetic': match.objectContaining({ amber: incoming }) }) }));
    imported.mockRestore();
  });

  it('keeps the masked import review after the controlled configuration applies the plan', async () => {
    const secret = 'synthetic-amber-controlled';
    const amber = schemaOption({ key: 'amber', flag: '--amber', target: 'launch', group: 'options', kind: { type: 'text' } });
    amber.sensitive = { value: true, certainty: 'verified' };
    amber.managed = 'entry_point';
    const workers = schemaOption({ key: 'workers', flag: '--workers', target: 'launch', group: 'options', kind: { type: 'integer' } });
    vi.mocked(api.providerOptionSchema).mockResolvedValue(effectiveSchema([], [amber, workers]));
    vi.mocked(api.providerOptionIssues).mockClear();
    let finishRevalidation!: (issues: Awaited<ReturnType<typeof api.providerOptionIssues>>) => void;
    const revalidation = new Promise<Awaited<ReturnType<typeof api.providerOptionIssues>>>(resolve => { finishRevalidation = resolve; });
    vi.mocked(api.providerOptionIssues).mockResolvedValueOnce([]).mockReturnValueOnce(revalidation);
    const imported = vi.spyOn(api, 'runtimeHelpImport').mockResolvedValue({ plan: [{ key: 'workers', values: [4] }], managed: ['--amber', secret], unrecognized: [`--unknown=${secret}`] });
    const onInvalid = vi.fn();
    // The app applies each patch to its own configuration state, which
    // re-renders this control with a new cfg (and so revalidates it).
    function Controlled() {
      const [cfg, setCfg] = useState<api.AppConfig>(config);
      return <>
        <button type="button" onClick={() => setCfg(old => ({ ...old, active_runtime: 'syn-2' }))}>Select another runtime</button>
        <ProviderOptions cfg={cfg} disabled={false} onChange={patch => setCfg(old => ({ ...old, ...patch }))} onInvalid={onInvalid} />
      </>;
    }
    render(<I18nProvider initialLocale="en"><Controlled /></I18nProvider>);
    await screen.findByLabelText(/^--workers/);
    await waitFor(() => expect(api.providerOptionIssues).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onInvalid).toHaveBeenLastCalledWith('provider-options', false));
    const text = `--amber ${secret} --workers 4 --unknown=${secret}`;
    const input = screen.getByRole('textbox', { name: 'Import command' });
    fireEvent.change(input, { target: { value: text } });
    fireEvent.click(screen.getByRole('combobox', { name: 'Command syntax' }));
    fireEvent.click(screen.getByRole('option', { name: 'POSIX argument quoting' }));
    fireEvent.click(screen.getByRole('button', { name: 'Import command' }));
    await waitFor(() => expect(screen.getByLabelText(/^--workers/)).toHaveValue('4'));
    // Observe the applied configuration while its second validation is pending.
    await waitFor(() => expect(api.providerOptionIssues).toHaveBeenCalledTimes(2));
    const review = screen.getByText(/--unknown=•••/);
    expect(review).toBeVisible();
    expect(review).toHaveTextContent('--amber •••');
    expect(review).not.toHaveTextContent(secret);
    expect(input).toHaveValue(text);
    expect(defined(vi.mocked(api.providerOptionIssues).mock.calls[1])[0].provider_options?.['custom.synthetic']).toEqual({ workers: 4 });
    expect(onInvalid).toHaveBeenLastCalledWith('provider-options', true);
    await act(async () => { finishRevalidation([]); });
    await waitFor(() => expect(onInvalid).toHaveBeenLastCalledWith('provider-options', false));
    const settledReview = screen.getByText(/--unknown=•••/);
    expect(settledReview).toBeVisible();
    expect(settledReview).toHaveTextContent('--amber •••');
    expect(settledReview).not.toHaveTextContent(secret);
    expect(screen.getByLabelText(/^--workers/)).toHaveValue('4');
    expect(input).toHaveValue(text);
    // Ignored words were never applied, so the valid result stays savable.
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(onInvalid).toHaveBeenLastCalledWith('provider-options', false);
    // Another runtime's options are not described by this review.
    fireEvent.click(screen.getByRole('button', { name: 'Select another runtime' }));
    await waitFor(() => expect(screen.queryByText(/--unknown=•••/)).not.toBeInTheDocument());
    imported.mockRestore();
  });

  it('masks a schema-sensitive value in the launch preview', async () => {
    const sensitive = schemaOption({ key: 'secret', flag: '--secret', target: 'launch', group: 'options', kind: { type: 'text' } });
    sensitive.sensitive = { value: true, certainty: 'verified' };
    vi.mocked(api.providerOptionSchema).mockResolvedValueOnce(effectiveSchema([], [sensitive]));
    const preview = vi.spyOn(api, 'providerCommandPreview').mockResolvedValue({ argv: ['/synthetic/engine', '--secret', 'synthetic-credential'] });
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={{ ...config, provider_options: { 'custom.synthetic': { secret: 'synthetic-credential' } } }} disabled={false} onChange={vi.fn()} onInvalid={vi.fn()} /></I18nProvider>);
    await screen.findByLabelText(/^--secret/);
    fireEvent.click(screen.getByRole('button', { name: 'Command preview' }));
    expect(await findCommand("/synthetic/engine \\\n  --secret '•••'")).toBeVisible();
    expect(screen.getByText(/hidden secret values/)).toBeVisible();
    expect(screen.queryByText(/synthetic-credential/)).not.toBeInTheDocument();
    preview.mockRestore();
  });

  it('lists declared facts that differ from reviewed help with provenance, the applied side and launch blocks', async () => {
    vi.mocked(api.providerOptionSchema).mockResolvedValueOnce(effectiveSchema([{ key: 'workers', flag: '--workers', target: 'launch', group: 'runtime', kind: { type: 'integer', min: 1, max: 8 } }], [fresh], {
      conflicts: [
        { key: 'fresh_switch', flag: '--fresh-switch', field: 'arity', observed: { min: 0, max: 0 }, declared: { min: 1, max: 1 }, declared_by: 'custom.synthetic manifest-v1', applies: 'declared', blocking: true },
        { key: 'label', flag: '--fresh-label', field: 'key', observed: 'fresh_label', declared: 'label', declared_by: 'custom.synthetic manifest-v1', applies: 'declared', blocking: false },
      ],
      metadata: { adapter: 'synthetic.adapter', revision: 'r1', builtin: false, applied: ['fresh_cache'], error: null, conflicts: [
        { key: 'fresh_mode', flag: '--fresh-mode', field: 'choices', observed: ['fast', 'safe'], declared: ['fast', 'exact'], declared_by: 'synthetic.adapter r1', applies: 'observed', blocking: false },
      ] },
    }));
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={config} disabled={false} onChange={vi.fn()} onInvalid={vi.fn()} /></I18nProvider>);
    const region = await screen.findByRole('region', { name: 'Option fact differences' });
    expect(within(region).getByText(/adapter synthetic\.adapter \(r1\)/)).toBeVisible();
    const rows = within(region).getAllByRole('listitem');
    const row = (flag: string) => rows.find(item => item.textContent?.includes(flag))!;
    expect(row('--fresh-switch')).toHaveTextContent('value count');
    expect(row('--fresh-switch')).toHaveTextContent('reviewed help: {"min":0,"max":0}');
    expect(row('--fresh-switch')).toHaveTextContent('custom.synthetic manifest-v1: {"min":1,"max":1}');
    expect(row('--fresh-switch')).toHaveTextContent('a saved value the reviewed help does not accept blocks launch');
    expect(row('--fresh-label')).toHaveTextContent('saved key');
    expect(row('--fresh-label')).toHaveTextContent("Using registration information");
    expect(row('--fresh-mode')).toHaveTextContent('reviewed help applies');
    expect(row('--fresh-mode')).not.toHaveTextContent('blocks launch');
  });

  it('shows a failed command preview without blocking the valid draft from being saved or started', async () => {
    // D21: the runtime was registered without a model, so the exact launch
    // command needs the fresh probe that start runs; the options stay valid.
    const preview = vi.spyOn(api, 'providerCommandPreview').mockRejectedValue('selected model requires a fresh adapter probe');
    const onInvalid = vi.fn(); const onChecking = vi.fn();
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={{ ...config, provider_options: { 'custom.synthetic': { workers: 2 } } }} disabled={false} onChange={vi.fn()} onInvalid={onInvalid} onChecking={onChecking} /></I18nProvider>);
    await screen.findByLabelText(/^--workers/);
    await waitFor(() => expect(onChecking).toHaveBeenLastCalledWith(false));
    expect(onInvalid).toHaveBeenLastCalledWith('provider-options', false);
    fireEvent.click(screen.getByRole('button', { name: 'Command preview' }));
    expect(await screen.findByText('selected model requires a fresh adapter probe')).toBeVisible();
    expect(onInvalid).toHaveBeenLastCalledWith('provider-options', false);
    expect(onInvalid).not.toHaveBeenCalledWith('provider-options', true);
    preview.mockRestore();
  });

  it('keeps a failed option check blocked and visible after a successful command preview', async () => {
    vi.mocked(api.providerOptionIssues).mockRejectedValue('Synthetic option check failed');
    const preview = vi.spyOn(api, 'providerCommandPreview').mockResolvedValue({ argv: ['/synthetic/engine', '--workers', '2'] });
    const onInvalid = vi.fn();
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={{ ...config, provider_options: { 'custom.synthetic': { workers: 2 } } }} disabled={false} onChange={vi.fn()} onInvalid={onInvalid} onChecking={vi.fn()} /></I18nProvider>);
    expect(await screen.findByText('Synthetic option check failed')).toBeVisible();
    await waitFor(() => expect(onInvalid).toHaveBeenLastCalledWith('provider-options', true));
    fireEvent.click(screen.getByRole('button', { name: 'Command preview' }));
    expect(await findCommand('/synthetic/engine \\\n  --workers 2')).toBeVisible();
    expect(screen.getByText('Synthetic option check failed')).toBeVisible();
    expect(onInvalid).toHaveBeenLastCalledWith('provider-options', true);
    preview.mockRestore();
  });

  it('renders manifest and help options with one renderer and saves into the profile', async () => {
    vi.mocked(api.providerOptionSchema).mockResolvedValue(effectiveSchema(
      [{ key: 'workers', flag: '--workers', target: 'launch', group: 'runtime', kind: { type: 'integer', min: 1, max: 8 } }], [fresh]));
    const onChange = vi.fn();
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={{ ...config, provider_options: { 'custom.synthetic': { workers: 2 } } }} disabled={false} onChange={onChange} onInvalid={vi.fn()} /></I18nProvider>);
    expect(await screen.findByLabelText(/^--workers/)).toHaveValue('2');
    fireEvent.click(screen.getByRole('button', { name: 'Add occurrence' }));
    expect(onChange).toHaveBeenLastCalledWith({ provider_options: { 'custom.synthetic': { workers: 2, fresh_pair: { spelling: null, occurrences: [['', '']] } } } });
    expect(screen.getByText("The reviewed help matches this runtime.")).toBeVisible();
  });

  it('saves a confirmed repetition pinned to the accepted help and revalidates', async () => {
    const effective = effectiveSchema([{ key: 'workers', flag: '--workers', target: 'launch', group: 'runtime', kind: { type: 'integer', min: 1, max: 8 } }], [fresh]);
    vi.mocked(api.providerOptionSchema).mockResolvedValue(effective);
    const confirm = vi.spyOn(api, 'runtimeHelpConfirmSyntax').mockResolvedValue(effective);
    const cfg = { ...config, provider_options: { 'custom.synthetic': { fresh_pair: { spelling: null, occurrences: [['a', 'b'], ['c', 'd']] } } } };
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={cfg} disabled={false} onChange={vi.fn()} onInvalid={vi.fn()} /></I18nProvider>);
    await screen.findByLabelText(/^--workers/);
    // Catalog options are adapter facts; only the help option offers confirmation.
    expect(screen.getAllByText(/^Confirm value syntax/)).toHaveLength(1);
    const issueCalls = vi.mocked(api.providerOptionIssues).mock.calls.length;
    fireEvent.click(screen.getByRole('combobox', { name: 'repeatable (--fresh-pair)' }));
    fireEvent.click(screen.getByRole('option', { name: 'Can repeat' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save confirmed syntax' }));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith(cfg, 'a'.repeat(64), { fresh_pair: { repeatable: true } }));
    await waitFor(() => expect(vi.mocked(api.providerOptionIssues).mock.calls.length).toBeGreaterThan(issueCalls));
    confirm.mockRestore();
  });

  it('shows stale confirmations with the help difference and re-pins only still-unknown facts', async () => {
    const items = { ...fresh, key: 'fresh_items', spellings: [{ flag: '--fresh-items' }], arity: { value: null, certainty: 'unknown' as const } };
    vi.mocked(api.providerOptionSchema).mockResolvedValue(effectiveSchema([], [fresh, items], {
      supplement: {
        fingerprint: 'c'.repeat(64), current: false, applied: [],
        options: { fresh_pair: { arity: { min: 1, max: 1 }, repeatable: true }, fresh_items: { arity: { min: 1, max: null } } },
        conflicts: [{ key: 'fresh_pair', field: 'arity', confirmed: { min: 1, max: 1 }, help: { min: 2, max: 2 } }],
      },
    }));
    const confirm = vi.spyOn(api, 'runtimeHelpConfirmSyntax').mockImplementation(async () => effectiveSchema([], [fresh, items]));
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={config} disabled={false} onChange={vi.fn()} onInvalid={vi.fn()} /></I18nProvider>);
    expect(await screen.findByText(/Confirmed for an earlier help/)).toBeVisible();
    expect(screen.getByText(/Differs from the current help \(arity: \{"min":2,"max":2\}\)/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm again for this help (fresh_pair, fresh_items)' }));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith(config, 'a'.repeat(64), {
      fresh_pair: { repeatable: true }, fresh_items: { arity: { min: 1, max: null } },
    }));
    confirm.mockRestore();
  });

  it('offers an explicit discard for an unreadable confirmation file', async () => {
    vi.mocked(api.providerOptionSchema).mockResolvedValue(effectiveSchema([], [fresh], { supplement_error: 'confirmed option syntax version 2 is not supported by this app' }));
    const clear = vi.spyOn(api, 'runtimeHelpClearConfirmedSyntax').mockResolvedValue(effectiveSchema([], [fresh]));
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={config} disabled={false} onChange={vi.fn()} onInvalid={vi.fn()} /></I18nProvider>);
    expect(await screen.findByText(/version 2 is not supported/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Discard all confirmations' }));
    await waitFor(() => expect(clear).toHaveBeenCalledWith(config));
    clear.mockRestore();
  });

  it('keeps the saved order record out of unknown values without per-row reorder controls', async () => {
    const items = { ...fresh, key: 'fresh_tag', spellings: [{ flag: '--fresh-tag' }], arity: { value: { min: 1, max: 1 }, certainty: 'verified' as const, source: { kind: 'help', document: 'stdout', start_line: 1, end_line: 1 } } };
    vi.mocked(api.providerOptionSchema).mockResolvedValue(effectiveSchema([], [fresh, items]));
    const saved = { fresh_pair: { spelling: null, occurrences: [['a', 'b']] }, fresh_tag: 'x',
      '@option_order': { version: 1, occurrences: [{ key: 'fresh_tag' }, { key: 'fresh_pair' }] } };
    const onInvalid = vi.fn();
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={{ ...config, provider_options: { 'custom.synthetic': saved } }} disabled={false} onChange={vi.fn()} onInvalid={onInvalid} /></I18nProvider>);
    await screen.findByLabelText(/^--fresh-tag/);
    await waitFor(() => expect(onInvalid).toHaveBeenLastCalledWith('provider-options', false));
    expect(screen.queryByRole('button', { name: /^Move (up|down)/ })).not.toBeInTheDocument();
    expect(screen.queryByText('@option_order')).not.toBeInTheDocument();
  });

  it('keeps the command paste box and preview outside the collapsed external-engine tools', async () => {
    render(<I18nProvider initialLocale="en"><ProviderOptions collapseTools hideDefaultsReset cfg={config} disabled={false} onChange={vi.fn()} onInvalid={vi.fn()} /></I18nProvider>);
    const input = await screen.findByRole('textbox', { name: 'Import command' });
    expect(input.closest('details')).toBeNull();
    expect(screen.getByRole('button', { name: 'Command preview' }).closest('details')).toBeNull();
  });

  it('shows a native preview rejection as its message and copies the shown command', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const preview = vi.spyOn(api, 'providerCommandPreview')
      .mockRejectedValueOnce({ kind: 'validation', message: 'Synthetic preview refusal' })
      .mockResolvedValueOnce({ argv: ['/synthetic/engine dir/serve', '--label', 'two words'] });
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={{ ...config, provider_options: { 'custom.synthetic': { workers: 2 } } }} disabled={false} onChange={vi.fn()} onInvalid={vi.fn()} /></I18nProvider>);
    await screen.findByLabelText(/^--workers/);
    fireEvent.click(screen.getByRole('button', { name: 'Command preview' }));
    expect(await screen.findByText('Synthetic preview refusal')).toBeVisible();
    expect(screen.queryByText('[object Object]')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Command preview' }));
    const command = "'/synthetic/engine dir/serve' \\\n  --label 'two words'";
    expect(await findCommand(command)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Copy command' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(command));
    expect(await screen.findByText('Copied')).toBeVisible();
    expect(screen.queryByText(/hidden secret values/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Launch is still blocked/)).not.toBeInTheDocument();
    preview.mockRestore();
  });

  it('defaults paste and copy to PowerShell on Windows and lets the copy format change on its own', async () => {
    const agent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
    const preview = vi.spyOn(api, 'providerCommandPreview').mockResolvedValue({ argv: ['C:\\Engines\\synthetic engine\\serve.exe', '--label', 'a b', '--path', '%TEMP%'] });
    const imported = vi.spyOn(api, 'runtimeHelpImport').mockResolvedValue({ plan: [], managed: [], unrecognized: [] });
    try {
      render(<I18nProvider initialLocale="en"><ProviderOptions cfg={{ ...config, provider_options: { 'custom.synthetic': { workers: 2 } } }} disabled={false} onChange={vi.fn()} onInvalid={vi.fn()} /></I18nProvider>);
      await screen.findByLabelText(/^--workers/);
      expect(screen.getByRole('combobox', { name: 'Command syntax' })).toHaveTextContent('PowerShell quoting');
      fireEvent.click(screen.getByRole('button', { name: 'Command preview' }));
      expect(await findCommand("& 'C:\\Engines\\synthetic engine\\serve.exe' `\n  --label 'a b' `\n  --path '%TEMP%'")).toBeVisible();
      expect(screen.getByRole('combobox', { name: 'Shown and copied as' })).toHaveTextContent('PowerShell quoting');
      expect(screen.queryByText(/can be replaced by the environment variable/)).not.toBeInTheDocument();
      fireEvent.change(screen.getByRole('textbox', { name: 'Import command' }), { target: { value: "& 'C:\\x y\\serve.exe' --workers 3" } });
      fireEvent.click(screen.getByRole('button', { name: 'Import command' }));
      await waitFor(() => expect(imported).toHaveBeenCalledWith(expect.any(Object), [], "& 'C:\\x y\\serve.exe' --workers 3", 'powershell', undefined));
      // cmd is available for copying, with a warning where cmd would expand;
      // the paste syntax stays as it was.
      fireEvent.click(screen.getByRole('combobox', { name: 'Shown and copied as' }));
      fireEvent.click(screen.getByRole('option', { name: 'Windows argument quoting' }));
      expect(screen.getByText('"C:\\Engines\\synthetic engine\\serve.exe" --label "a b" --path %TEMP%')).toBeVisible();
      expect(screen.getByText(/can be replaced by the environment variable/)).toBeVisible();
      expect(screen.getByRole('combobox', { name: 'Command syntax' })).toHaveTextContent('PowerShell quoting');
    } finally {
      agent.mockRestore(); preview.mockRestore(); imported.mockRestore();
    }
  });

  it("shows the engine's own command by default and AioLM's helper command on request", async () => {
    const agent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
    const preview = vi.spyOn(api, 'providerCommandPreview').mockResolvedValue({
      argv: ['C:\\Synthetic\\aiolm-helper.exe', 'serve', '--', 'aiolm-auto-argv-v1', '{"version":1}'],
      engine_argv: ['C:\\Synthetic\\synthetic-engine.exe', 'serve', 'llm', '--model', 'C:\\models\\synthetic model.gguf', '--top-k', '20', '--speculative', 'mtp'],
    });
    try {
      render(<I18nProvider initialLocale="en"><ProviderOptions cfg={{ ...config, provider_options: { 'custom.synthetic': { workers: 2 } } }} disabled={false} onChange={vi.fn()} onInvalid={vi.fn()} /></I18nProvider>);
      await screen.findByLabelText(/^--workers/);
      fireEvent.click(screen.getByRole('button', { name: 'Command preview' }));
      const engine = "C:\\Synthetic\\synthetic-engine.exe serve llm `\n  --model 'C:\\models\\synthetic model.gguf' `\n  --top-k '20' `\n  --speculative mtp";
      expect(await findCommand(engine)).toBeVisible();
      expect(screen.getByRole('combobox', { name: 'Command' })).toHaveTextContent('Run the inference engine directly');
      expect(screen.queryByText(/aiolm-auto-argv-v1/)).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('checkbox', { name: 'One option per line' }));
      expect(getCommand("C:\\Synthetic\\synthetic-engine.exe serve llm --model 'C:\\models\\synthetic model.gguf' --top-k '20' --speculative mtp")).toBeVisible();
      fireEvent.click(screen.getByRole('combobox', { name: 'Command' }));
      fireEvent.click(screen.getByRole('option', { name: 'Command AioLM runs' }));
      // The helper's JSON argument holds quotes, so 5.1-safe Start-Process is used.
      expect(getCommand("Start-Process -FilePath 'C:\\Synthetic\\aiolm-helper.exe' -ArgumentList 'serve -- aiolm-auto-argv-v1 \"{\\\"version\\\":1}\"' -NoNewWindow -Wait")).toBeVisible();
    } finally {
      agent.mockRestore(); preview.mockRestore();
    }
  });

  it('offers no command choice when AioLM runs the engine itself', async () => {
    const preview = vi.spyOn(api, 'providerCommandPreview').mockResolvedValue({ argv: ['/synthetic/engine', '--workers', '2'] });
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={{ ...config, provider_options: { 'custom.synthetic': { workers: 2 } } }} disabled={false} onChange={vi.fn()} onInvalid={vi.fn()} /></I18nProvider>);
    await screen.findByLabelText(/^--workers/);
    fireEvent.click(screen.getByRole('button', { name: 'Command preview' }));
    expect(await findCommand('/synthetic/engine \\\n  --workers 2')).toBeVisible();
    expect(screen.queryByRole('combobox', { name: 'Command' })).not.toBeInTheDocument();
    preview.mockRestore();
  });

  it('copies values Windows PowerShell 5.1 would drop or break through Start-Process', async () => {
    const agent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
    const preview = vi.spyOn(api, 'providerCommandPreview').mockResolvedValue({ argv: ['C:\\Engines\\serve.exe', '--empty', '', '--say', 'say "hi"'] });
    try {
      render(<I18nProvider initialLocale="en"><ProviderOptions cfg={{ ...config, provider_options: { 'custom.synthetic': { workers: 2 } } }} disabled={false} onChange={vi.fn()} onInvalid={vi.fn()} /></I18nProvider>);
      await screen.findByLabelText(/^--workers/);
      fireEvent.click(screen.getByRole('button', { name: 'Command preview' }));
      expect(await screen.findByText("Start-Process -FilePath 'C:\\Engines\\serve.exe' -ArgumentList '--empty \"\" --say \"say \\\"hi\\\"\"' -NoNewWindow -Wait")).toBeVisible();
      expect(screen.queryByText(/can be replaced by the environment variable/)).not.toBeInTheDocument();
    } finally {
      agent.mockRestore(); preview.mockRestore();
    }
  });

  it('sets the paste syntax from line continuations unless the user picked one', async () => {
    const agent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
    const imported = vi.spyOn(api, 'runtimeHelpImport').mockResolvedValue({ plan: [], managed: [], unrecognized: [] });
    try {
      render(<I18nProvider initialLocale="en"><ProviderOptions cfg={{ ...config, provider_options: { 'custom.synthetic': { workers: 2 } } }} disabled={false} onChange={vi.fn()} onInvalid={vi.fn()} /></I18nProvider>);
      await screen.findByLabelText(/^--workers/);
      const box = screen.getByRole('textbox', { name: 'Import command' });
      const bash = 'python -m engine \\\n  --workers 3';
      fireEvent.change(box, { target: { value: bash } });
      expect(screen.getByRole('combobox', { name: 'Command syntax' })).toHaveTextContent('POSIX argument quoting');
      expect(screen.getByText(/Syntax set from the pasted command: POSIX argument quoting/)).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: 'Import command' }));
      await waitFor(() => expect(imported).toHaveBeenCalledWith(expect.any(Object), [], bash, 'posix', undefined));
      // A syntax the user picks is kept even when the text suggests another.
      fireEvent.click(screen.getByRole('combobox', { name: 'Command syntax' }));
      fireEvent.click(screen.getByRole('option', { name: 'Windows argument quoting' }));
      fireEvent.change(box, { target: { value: 'serve.exe `\n --workers 4' } });
      expect(screen.getByRole('combobox', { name: 'Command syntax' })).toHaveTextContent('Windows argument quoting');
      expect(screen.queryByText(/Syntax set from the pasted command/)).not.toBeInTheDocument();
      // Clearing the paste box resets manual syntax lock and clears any auto-detected notice.
      fireEvent.change(box, { target: { value: '   ' } });
      fireEvent.change(box, { target: { value: bash } });
      expect(screen.getByText(/Syntax set from the pasted command: POSIX argument quoting/)).toBeVisible();
      fireEvent.change(box, { target: { value: '   ' } });
      expect(screen.queryByText(/Syntax set from the pasted command/)).not.toBeInTheDocument();
    } finally {
      agent.mockRestore(); imported.mockRestore();
    }
  });

  it('styles the multiline checkbox inline while keeping its accessible name and toggle behavior', async () => {
    const preview = vi.spyOn(api, 'providerCommandPreview').mockResolvedValue({
      argv: ['/synthetic/engine', '--workers', '2', '--port', '8080'],
    });
    try {
      render(<I18nProvider initialLocale="en"><ProviderOptions cfg={{ ...config, provider_options: { 'custom.synthetic': { workers: 2 } } }} disabled={false} onChange={vi.fn()} onInvalid={vi.fn()} /></I18nProvider>);
      await screen.findByLabelText(/^--workers/);
      fireEvent.click(screen.getByRole('button', { name: 'Command preview' }));
      expect(await findCommand('/synthetic/engine \\\n  --workers 2 \\\n  --port 8080')).toBeVisible();
      const checkbox = screen.getByRole('checkbox', { name: 'One option per line' });
      expect(checkbox).toHaveClass('model-settings-checkbox');
      expect(checkbox.closest('label')).toHaveClass('model-settings-command-check');
      fireEvent.click(checkbox);
      expect(getCommand('/synthetic/engine --workers 2 --port 8080')).toBeVisible();
      expect(screen.getByRole('button', { name: 'Copy command' })).toHaveAttribute('data-icon', 'copy');
    } finally {
      preview.mockRestore();
    }
  });

  it('keeps saved secrets when a masked preview is pasted back', async () => {
    const sensitive = schemaOption({ key: 'secret', flag: '--secret', target: 'launch', group: 'options', kind: { type: 'text' } });
    sensitive.sensitive = { value: true, certainty: 'verified' };
    const label = schemaOption({ key: 'label', flag: '--label', target: 'launch', group: 'options', kind: { type: 'text' } });
    vi.mocked(api.providerOptionSchema).mockResolvedValueOnce(effectiveSchema([], [sensitive, label]));
    const imported = vi.spyOn(api, 'runtimeHelpImport').mockResolvedValue({ plan: [
      { key: 'secret', values: ['•••'] }, { key: 'label', values: ['fresh'] },
    ], managed: [], unrecognized: [] });
    const onChange = vi.fn();
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={{ ...config, provider_options: { 'custom.synthetic': { secret: 'synthetic-credential', label: 'old' } } }} disabled={false} onChange={onChange} onInvalid={vi.fn()} /></I18nProvider>);
    await screen.findByLabelText(/^--secret/);
    fireEvent.change(screen.getByRole('textbox', { name: 'Import command' }), { target: { value: "/synthetic/engine --secret '•••' --label fresh" } });
    fireEvent.click(screen.getByRole('button', { name: 'Import command' }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(match.objectContaining({ provider_options: match.objectContaining({
      'custom.synthetic': match.objectContaining({ secret: 'synthetic-credential', label: 'fresh' }) }) })));
    expect(await screen.findByText(/were not imported; the saved values were kept: secret/)).toBeVisible();
    imported.mockRestore();
  });

  it('shows the command with the reason launch is blocked and flags hidden secrets', async () => {
    const preview = vi.spyOn(api, 'providerCommandPreview').mockResolvedValue({
      argv: ['/synthetic/engine', '--workers', '2', '--token', '[REDACTED]'],
      launch_blocked: 'selected model requires a fresh adapter probe',
    });
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={{ ...config, provider_options: { 'custom.synthetic': { workers: 2 } } }} disabled={false} onChange={vi.fn()} onInvalid={vi.fn()} /></I18nProvider>);
    await screen.findByLabelText(/^--workers/);
    fireEvent.click(screen.getByRole('button', { name: 'Command preview' }));
    expect(await findCommand("/synthetic/engine \\\n  --workers 2 \\\n  --token '[REDACTED]'")).toBeVisible();
    expect(screen.getByText(/Launch is still blocked: selected model requires a fresh adapter probe/)).toBeVisible();
    expect(screen.getByText(/hidden secret values/)).toBeVisible();
    preview.mockRestore();
  });

  it('keeps saved help values when the runtime changed and says why launch is blocked', async () => {
    vi.mocked(api.providerOptionSchema).mockResolvedValue(effectiveSchema([], [], {
      help_state: 'stale', help_detail: 'the runtime, its declared artifacts or its help command changed since its options were reviewed',
      accepted_fingerprint: 'b'.repeat(64),
    }));
    const onInvalid = vi.fn();
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={{ ...config, provider_options: { 'custom.synthetic': { fresh_pair: { spelling: null, occurrences: [['a', 'b']] } } } }} disabled={false} onChange={vi.fn()} onInvalid={onInvalid} /></I18nProvider>);
    expect(await screen.findByText(/changed since its options were reviewed/)).toBeVisible();
    expect(screen.getByText('fresh_pair')).toBeVisible();
    await waitFor(() => expect(onInvalid).toHaveBeenCalledWith('provider-options', true));
  });
});

describe('catalog command import before runtime selection', () => {
  it('retains a rejected JSON draft when its validation listener changes and resets only for a new saved value', async () => {
    const option: api.ProviderOption = { key: 'payload', flag: '--payload', target: 'launch', group: 'runtime', kind: { type: 'json' } };
    vi.mocked(api.providerCatalog).mockResolvedValue([{ id: 'vllm', engine: 'Synthetic JSON engine', server: 'synthetic', options: [option], availability: { supported: true, detail: '' } }]);
    vi.mocked(api.providerRuntimes).mockResolvedValue([]);
    vi.mocked(api.providerOptionIssues).mockResolvedValue([]);
    const cfg = { ...testConfig, active_provider: 'vllm' as const, active_runtime: '', provider_options: { vllm: { payload: { seed: 17 } } } };
    const onChange = vi.fn(); const previousInvalid = vi.fn(); const nextInvalid = vi.fn();
    const view = (value: api.AppConfig, onInvalid: (key: string, invalid: boolean) => void) => <I18nProvider initialLocale="en"><ProviderOptions cfg={value} disabled={false} onInvalid={onInvalid} onChange={onChange} /></I18nProvider>;
    const rendered = render(view(cfg, previousInvalid));
    const field = await screen.findByLabelText(/^--payload/);
    const draft = '{"seed":';
    fireEvent.change(field, { target: { value: draft } });
    expect(field).toHaveValue(draft);
    expect(previousInvalid.mock.calls.filter(([key]) => key === 'provider:payload').at(-1)).toEqual(['provider:payload', true]);
    rendered.rerender(view(cfg, nextInvalid));
    expect(field).toHaveValue(draft);
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toBeVisible();
    expect(previousInvalid.mock.calls.filter(([key]) => key === 'provider:payload').at(-1)).toEqual(['provider:payload', false]);
    expect(nextInvalid.mock.calls.filter(([key]) => key === 'provider:payload').at(-1)).toEqual(['provider:payload', true]);
    expect(onChange).not.toHaveBeenCalled();
    expect(cfg.provider_options.vllm.payload).toEqual({ seed: 17 });
    fireEvent.change(field, { target: { value: '{"seed":18}' } });
    expect(field).not.toHaveAttribute('aria-invalid');
    expect(nextInvalid.mock.calls.filter(([key]) => key === 'provider:payload').at(-1)).toEqual(['provider:payload', false]);
    expect(onChange).toHaveBeenLastCalledWith({ provider_options: { vllm: { payload: { seed: 18 } } } });
    fireEvent.change(field, { target: { value: draft } });
    expect(field).toHaveAttribute('aria-invalid', 'true');
    rendered.rerender(view({ ...cfg, provider_options: { vllm: { payload: { seed: 19 } } } }, nextInvalid));
    expect(JSON.parse((field as HTMLTextAreaElement).value)).toEqual({ seed: 19 });
    expect(field).not.toHaveAttribute('aria-invalid');
    expect(nextInvalid.mock.calls.filter(([key]) => key === 'provider:payload').at(-1)).toEqual(['provider:payload', false]);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('keeps an unserializable JSON draft recoverable without changing the catalog settings', async () => {
    const option: api.ProviderOption = { key: 'payload', flag: '--payload', target: 'launch', group: 'runtime', kind: { type: 'json' } };
    vi.mocked(api.providerCatalog).mockResolvedValue([{ id: 'vllm', engine: 'Synthetic JSON engine', server: 'synthetic', options: [option], availability: { supported: true, detail: '' } }]);
    vi.mocked(api.providerRuntimes).mockResolvedValue([]);
    vi.mocked(api.providerOptionIssues).mockResolvedValue([]);
    let changes = 0;
    function Editor() {
      const [cfg, setCfg] = useState<api.AppConfig>({ ...testConfig, active_provider: 'vllm', active_runtime: '', provider_options: { vllm: { payload: { seed: 17 } } } });
      return <ProviderOptions cfg={cfg} disabled={false} onInvalid={vi.fn()} onChange={next => {
        changes++;
        setCfg(current => ({ ...current, ...next }));
      }} />;
    }
    render(<I18nProvider initialLocale="en"><Editor /></I18nProvider>);
    const field = await screen.findByLabelText(/^--payload/);
    const draft = '['.repeat(50000) + '0' + ']'.repeat(50000);
    expect(() => fireEvent.change(field, { target: { value: draft } })).not.toThrow();
    expect(field).toHaveValue(draft);
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toBeVisible();
    expect(changes).toBe(0);
    fireEvent.change(field, { target: { value: '{"seed":18}' } });
    expect(field).not.toHaveAttribute('aria-invalid');
    expect(changes).toBe(1);
  });

  it('keeps JSON drafts and rejects rounded catalog imports without replacing model or saved values', async () => {
    const option: api.ProviderOption = { key: 'payload', flag: '--payload', target: 'launch', group: 'runtime', kind: { type: 'json' } };
    vi.mocked(api.providerCatalog).mockResolvedValue([{ id: 'vllm', engine: 'Synthetic JSON engine', server: 'synthetic', options: [option], availability: { supported: true, detail: '' } }]);
    vi.mocked(api.providerRuntimes).mockResolvedValue([]);
    vi.mocked(api.providerOptionIssues).mockResolvedValue([]);
    const imported = vi.spyOn(api, 'providerImportCommand').mockResolvedValue({ options: JSON.parse('{"payload":{"seed":9007199254740993}}') as { payload: { seed: number } }, model: '/synthetic/replacement.model', issues: [], managed: [], unrecognized: [] });
    const onChange = vi.fn(); const onInvalid = vi.fn();
    const cfg = { ...testConfig, active_provider: 'vllm' as const, active_runtime: '', provider_options: { vllm: { payload: '9007199254740993' } } };
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={cfg} disabled={false} onChange={onChange} onInvalid={onInvalid} /></I18nProvider>);
    const field = await screen.findByLabelText(/^--payload/);
    expect(field).toHaveValue('"9007199254740993"');
    const draft = '{"seed":9007199254740993}';
    fireEvent.change(field, { target: { value: draft } });
    expect(field).toHaveValue(draft);
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(field).toHaveAccessibleDescription(runtimeOptionsCopy.en.jsonNumberRange);
    expect(onChange).not.toHaveBeenCalled();
    expect(onInvalid).toHaveBeenCalledWith('provider:payload', true);
    fireEvent.change(field, { target: { value: '{"seed":17,"ratio":0.5}' } });
    expect(field).not.toHaveAttribute('aria-invalid');
    expect(onChange).toHaveBeenLastCalledWith({ provider_options: { vllm: { payload: { seed: 17, ratio: 0.5 } } } });
    onChange.mockClear();
    fireEvent.change(screen.getByRole('textbox', { name: 'Import command' }), { target: { value: '--payload synthetic-json' } });
    fireEvent.click(screen.getByRole('combobox', { name: 'Command syntax' }));
    fireEvent.click(screen.getByRole('option', { name: 'Windows argument quoting' }));
    fireEvent.click(screen.getByRole('button', { name: 'Import command' }));
    await waitFor(() => expect(imported).toHaveBeenCalled());
    expect(await screen.findByText(runtimeOptionsCopy.en.jsonNumberRange)).toBeVisible();
    expect(onChange).not.toHaveBeenCalled();
    expect(cfg.provider_options.vllm.payload).toBe('9007199254740993');
    imported.mockRestore();
  });

  it('applies recognized options and displays managed-argument issues without replacing the selected model', async () => {
    const option: api.ProviderOption = { key: 'max_model_len', flag: '--max-model-len', target: 'launch', group: 'runtime', kind: { type: 'integer', min: 1, max: 65536 } };
    vi.mocked(api.providerCatalog).mockResolvedValue([{ id: 'vllm', engine: 'vLLM', server: 'vllm serve', options: [option], availability: { supported: true, detail: '' } }]);
    vi.mocked(api.providerRuntimes).mockResolvedValue([]);
    vi.mocked(api.providerOptionIssues).mockResolvedValue([]);
    const imported = vi.spyOn(api, 'providerImportCommand').mockResolvedValue({ options: { max_model_len: 4096 }, issues: [], managed: [], unrecognized: [] });
    const onChange = vi.fn();
    const cfg = { ...testConfig, active_provider: 'vllm' as const, active_runtime: '', active_model: '/synthetic/selected.model' };
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={cfg} disabled={false} onChange={onChange} onInvalid={vi.fn()} /></I18nProvider>);
    await screen.findByLabelText(/^--max-model-len/);
    fireEvent.change(screen.getByRole('textbox', { name: 'Import command' }), { target: { value: '--max-model-len 4096' } });
    fireEvent.click(screen.getByRole('combobox', { name: 'Command syntax' }));
    fireEvent.click(screen.getByRole('option', { name: 'Windows argument quoting' }));
    fireEvent.click(screen.getByRole('button', { name: 'Import command' }));
    await waitFor(() => expect(imported).toHaveBeenCalledWith('vllm', '--max-model-len 4096', 'windows'));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({ provider_options: { ...cfg.provider_options, vllm: { max_model_len: 4096 } } }));
    onChange.mockClear();
    imported.mockResolvedValue({ options: {}, issues: [{ key: 'managed', message: 'Review app-managed arguments: --port 8000' }] });
    fireEvent.change(screen.getByRole('textbox', { name: 'Import command' }), { target: { value: '--port 8000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Import command' }));
    expect(await screen.findByText('Review app-managed arguments: --port 8000')).toBeVisible();
    expect(onChange).not.toHaveBeenCalled();
    imported.mockRestore();
  });
});

describe('in-place runtime and option recovery', () => {
  const provider = 'custom.retry';
  const options: api.ProviderOption[] = [
    { key: 'workers', flag: '--workers', target: 'launch', group: 'memory', kind: { type: 'integer' } },
  ];
  const catalog: api.ProviderDescription[] = [
    { id: provider, engine: 'Retry engine', server: 'synthetic', availability: { supported: true, detail: '' }, options },
  ];
  const runtimes: api.RuntimeInstance[] = [
    { provider, id: 'build', engine: 'Retry engine', server: 'synthetic', accelerator: 'cpu', installation: 'external', location: 'synthetic-runtime', available: true, problems: [] },
  ];
  const configuration = (): api.AppConfig => ({
    ...structuredClone(testConfig), active_provider: provider, active_runtime: 'build', active_model: 'models/retained.gguf',
    provider_options: { [provider]: { workers: 2 }, 'llama.cpp': { future: { order: ['second', 'first'] } } },
    chat_options: { stop: ['second', 'first'] },
    settings_profiles: {
      version: 1, revision: 7, legacy_imported: true, default_profile_id: 'retry-profile',
      entries: [{ provider, id: 'retry-profile', name: 'Retry profile', scope: 'global', revision: 2,
        settings: { provider_options: { [provider]: { workers: 2 } } }, system_prompt: '  Keep instructions\n' }],
      applied: { 'session:work': { provider, model: 'models/retained.gguf', profile_id: 'retry-profile',
        settings: { chat_options: { stop: ['second', 'first'] } }, system_prompt: '  Keep instructions\n' } },
    },
  });

  beforeEach(() => {
    vi.mocked(api.providerCatalog).mockReset().mockResolvedValue(catalog);
    vi.mocked(api.providerRuntimes).mockReset().mockResolvedValue(runtimes);
    vi.mocked(api.providerRuntimeOptions).mockReset().mockResolvedValue(options);
    // These are separate production reads. Neither mock calls the other.
    vi.mocked(api.providerOptionSchema).mockReset().mockResolvedValue(effectiveSchema(options));
    vi.mocked(api.providerOptionIssues).mockReset().mockResolvedValue([]);
  });

  function mountOptions(cfg: api.AppConfig, initiallyDisabled = false) {
    const onChange = vi.fn(); const onInvalid = vi.fn(); const onChecking = vi.fn();
    function RecoveryHost({ disabled }: { disabled: boolean }) {
      const [invalid, setInvalid] = useState<Set<string>>(new Set());
      const [checking, setChecking] = useState(true);
      const reportInvalid = useCallback((key: string, value: boolean) => {
        onInvalid(key, value);
        setInvalid(previous => {
          if (previous.has(key) === value) return previous;
          const next = new Set(previous); if (value) next.add(key); else next.delete(key); return next;
        });
      }, []);
      const reportChecking = useCallback((value: boolean) => { onChecking(value); setChecking(value); }, []);
      return <>
        <ProviderOptions cfg={cfg} disabled={disabled} onChange={onChange} onInvalid={reportInvalid} onChecking={reportChecking} />
        <button type="button" disabled={disabled || checking || invalid.size > 0}>Save recovery draft</button>
      </>;
    }
    const view = (disabled: boolean) => <I18nProvider initialLocale="en"><RecoveryHost disabled={disabled} /></I18nProvider>;
    const rendered = render(view(initiallyDisabled));
    return { ...rendered, onChange, onInvalid, onChecking, setDisabled: (disabled: boolean) => rendered.rerender(view(disabled)) };
  }

  it('retries a failed inventory locally without claiming readiness or changing the selected configuration', async () => {
    vi.mocked(api.providerRuntimes).mockRejectedValueOnce(new Error('Synthetic inventory retry failure'));
    const cfg = configuration(); const before = structuredClone(cfg);
    const onReady = vi.fn(); const onChange = vi.fn(); const onProvider = vi.fn();
    const view = (disabled: boolean) => <I18nProvider initialLocale="en"><ProviderRuntimeControl cfg={cfg} disabled={disabled} onReady={onReady} onChange={onChange} onProvider={onProvider} /></I18nProvider>;
    const rendered = render(view(true));
    expect(await screen.findByText(/Synthetic inventory retry failure/)).toBeVisible();
    expect(onReady).toHaveBeenLastCalledWith(null);
    const locked = screen.getByRole('button', { name: 'Refresh' });
    expect(locked).toBeDisabled(); fireEvent.click(locked);
    expect(api.providerCatalog).toHaveBeenCalledTimes(1);
    expect(api.providerRuntimes).toHaveBeenCalledTimes(1);
    rendered.rerender(view(false));
    let resolveCatalog!: (value: api.ProviderDescription[]) => void;
    let resolveRuntimes!: (value: api.RuntimeInstance[]) => void;
    vi.mocked(api.providerCatalog).mockReturnValueOnce(new Promise(resolve => { resolveCatalog = resolve; }));
    vi.mocked(api.providerRuntimes).mockReturnValueOnce(new Promise(resolve => { resolveRuntimes = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(api.providerRuntimes).toHaveBeenCalledTimes(2));
    expect(api.providerCatalog).toHaveBeenLastCalledWith(true);
    expect(screen.getByRole('status')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Refresh' })).not.toBeInTheDocument();
    expect(onReady).toHaveBeenLastCalledWith(null);
    await act(async () => { resolveCatalog(structuredClone(catalog)); });
    expect(onReady).toHaveBeenLastCalledWith(null);
    expect(screen.getByRole('status')).toBeVisible();
    await act(async () => { resolveRuntimes(structuredClone(runtimes)); });
    await waitFor(() => expect(onReady).toHaveBeenLastCalledWith(true));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /build/ })).toBeChecked();
    expect(api.providerCatalog).toHaveBeenCalledTimes(2);
    expect(api.providerRuntimes).toHaveBeenCalledTimes(2);
    expect(onChange).not.toHaveBeenCalled(); expect(onProvider).not.toHaveBeenCalled();
    expect(cfg).toEqual(before);
  });

  it.each(['declaration', 'effective'] as const)('recovers an independent %s failure only after both fresh schema reads and validation settle', async failure => {
    const message = `Synthetic ${failure} retry failure`;
    if (failure === 'declaration') vi.mocked(api.providerRuntimeOptions).mockRejectedValueOnce(new Error(message));
    else vi.mocked(api.providerOptionSchema).mockRejectedValueOnce(new Error(message));
    const cfg = configuration(); const before = structuredClone(cfg);
    const state = mountOptions(cfg, true);
    expect(await screen.findByText(message, { exact: false })).toBeVisible();
    await waitFor(() => expect(state.onChecking).toHaveBeenLastCalledWith(false));
    expect(state.onInvalid).toHaveBeenCalledWith('provider-options', true);
    expect(screen.getByRole('button', { name: 'Save recovery draft' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Clear value' })).not.toBeInTheDocument();
    const locked = screen.getByRole('button', { name: 'Retry' });
    expect(locked).toBeDisabled(); fireEvent.click(locked);
    expect(api.providerRuntimeOptions).toHaveBeenCalledTimes(1);
    expect(api.providerOptionSchema).toHaveBeenCalledTimes(1);
    state.setDisabled(false);
    let resolveDeclarations!: (value: api.ProviderOption[]) => void;
    let resolveEffective!: (value: ReturnType<typeof effectiveSchema>) => void;
    vi.mocked(api.providerRuntimeOptions).mockReturnValueOnce(new Promise(resolve => { resolveDeclarations = resolve; }));
    vi.mocked(api.providerOptionSchema).mockReturnValueOnce(new Promise(resolve => { resolveEffective = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(api.providerRuntimeOptions).toHaveBeenCalledTimes(2));
    expect(api.providerOptionSchema).toHaveBeenCalledTimes(2);
    expect(api.providerCatalog).toHaveBeenCalledTimes(2);
    expect(state.onChecking).toHaveBeenLastCalledWith(true);
    expect(screen.getByRole('button', { name: 'Save recovery draft' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear value' })).not.toBeInTheDocument();
    await act(async () => { resolveDeclarations(structuredClone(options)); });
    expect(state.onChecking).toHaveBeenLastCalledWith(true);
    expect(screen.getByRole('button', { name: 'Save recovery draft' })).toBeDisabled();
    await act(async () => { resolveEffective(structuredClone(effectiveSchema(options))); });
    await waitFor(() => expect(state.onChecking).toHaveBeenLastCalledWith(false));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save recovery draft' })).toBeEnabled());
    expect(screen.getByLabelText(/^--workers/)).toHaveValue('2');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(state.onInvalid).toHaveBeenLastCalledWith('provider-options', false);
    expect(api.providerOptionIssues).toHaveBeenLastCalledWith(cfg);
    expect(api.providerRuntimeOptions).toHaveBeenCalledTimes(2);
    expect(api.providerOptionSchema).toHaveBeenCalledTimes(2);
    expect(state.onChange).not.toHaveBeenCalled(); expect(cfg).toEqual(before);
  });

  it('keeps invalid input and search hidden during retry and restores them only with fresh same-runtime facts', async () => {
    vi.mocked(api.providerRuntimeOptions).mockRejectedValueOnce(new Error('Synthetic declarations temporarily unavailable'));
    const cfg = configuration(); const before = structuredClone(cfg);
    const state = mountOptions(cfg);
    expect(await screen.findByText(/Synthetic declarations temporarily unavailable/)).toBeVisible();
    const field = await screen.findByLabelText(/^--workers/);
    const search = screen.getByRole('searchbox', { name: 'Search options' });
    fireEvent.change(field, { target: { value: 'invalid-number' } });
    fireEvent.change(search, { target: { value: 'workers' } });
    expect(field).toHaveValue('invalid-number'); expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: 'Save recovery draft' })).toBeDisabled();
    let resolveDeclarations!: (value: api.ProviderOption[]) => void;
    let resolveEffective!: (value: ReturnType<typeof effectiveSchema>) => void;
    vi.mocked(api.providerRuntimeOptions).mockReturnValueOnce(new Promise(resolve => { resolveDeclarations = resolve; }));
    vi.mocked(api.providerOptionSchema).mockReturnValueOnce(new Promise(resolve => { resolveEffective = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(api.providerOptionSchema).toHaveBeenCalledTimes(2));
    expect(field).toBeInTheDocument(); expect(search).toBeInTheDocument();
    expect(field).not.toBeVisible(); expect(search).not.toBeVisible();
    expect(field).toBeDisabled();
    expect(field.closest('[hidden]')).toHaveAttribute('inert');
    expect(screen.queryByRole('textbox', { name: /^--workers/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('searchbox', { name: 'Search options' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reset options to defaults' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save recovery draft' })).toBeDisabled();
    expect(state.onChange).not.toHaveBeenCalled(); expect(cfg).toEqual(before);
    await act(async () => {
      resolveDeclarations(structuredClone(options));
      resolveEffective(structuredClone(effectiveSchema(options)));
    });
    await waitFor(() => expect(state.onChecking).toHaveBeenLastCalledWith(false));
    expect(screen.getByLabelText(/^--workers/)).toBe(field);
    expect(screen.getByRole('searchbox', { name: 'Search options' })).toBe(search);
    expect(field).toBeVisible(); expect(field).toBeEnabled();
    expect(field).toHaveValue('invalid-number'); expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(search).toBeVisible(); expect(search).toHaveValue('workers');
    expect(field.closest('[hidden], [inert]')).toBeNull();
    expect(state.onInvalid).toHaveBeenCalledWith('schema:workers', true);
    expect(state.onInvalid).toHaveBeenLastCalledWith('provider-options', false);
    expect(screen.getByRole('button', { name: 'Save recovery draft' })).toBeDisabled();
    expect(state.onChange).not.toHaveBeenCalled(); expect(cfg).toEqual(before);
  });

  it('reveals conditionally hidden vLLM schema options on search or explicit inactive-options toggle', async () => {
    const vllmOptions: api.ProviderOption[] = [
      { key: 'enable_lora', flag: '--enable-lora', group: 'lora', target: 'launch', kind: { type: 'flag' }, runtime_default: 'false' },
      { key: 'max_loras', flag: '--max-loras', group: 'lora', target: 'launch', kind: { type: 'integer' }, runtime_default: '1' },
      { key: 'max_lora_rank', flag: '--max-lora-rank', group: 'lora', target: 'launch', kind: { type: 'integer' }, runtime_default: '16' },
    ];
    vi.mocked(api.providerCatalog).mockResolvedValue([]);
    vi.mocked(api.providerRuntimes).mockResolvedValue([]);
    vi.mocked(api.providerRuntimeOptions).mockResolvedValue(vllmOptions);
    vi.mocked(api.providerOptionSchema).mockResolvedValue(effectiveSchema(vllmOptions));
    vi.mocked(api.providerOptionIssues).mockResolvedValue([]);
    const cfg: api.AppConfig = { ...testConfig, active_provider: 'vllm', active_runtime: 'build', provider_options: { vllm: {} } };
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={cfg} disabled={false} onChange={vi.fn()} onInvalid={vi.fn()} /></I18nProvider>);

    expect(await screen.findByLabelText(/^--enable-lora/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/^--max-loras/)).not.toBeInTheDocument();
    const toggle = screen.getByRole('button', { name: 'Show inactive options (2)' });
    expect(toggle).toBeVisible();

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search options' }), { target: { value: 'max_loras' } });
    expect(await screen.findByLabelText(/^--max-loras/)).toBeEnabled();
    expect(screen.getByText(/Inactive while --enable-lora is off/)).toBeVisible();

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search options' }), { target: { value: '' } });
    await waitFor(() => expect(screen.queryByLabelText(/^--max-loras/)).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Show inactive options (2)' }));
    expect(await screen.findByLabelText(/^--max-loras/)).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Hide inactive options' })).toBeVisible();
  });

  it('reveals hidden legacy catalog options for MLX via inactive toggle', async () => {
    const mlxOptions: api.ProviderOption[] = [
      { key: 'kv_bits', flag: '--kv-bits', group: 'memory', target: 'launch', kind: { type: 'number' } },
      { key: 'kv_group_size', flag: '--kv-group-size', group: 'memory', target: 'launch', kind: { type: 'integer' } },
    ];
    vi.mocked(api.providerCatalog).mockResolvedValue([{ id: 'mlx-vlm', engine: 'mlx-vlm', server: 'synthetic', availability: { supported: true, detail: '' }, options: mlxOptions }]);
    vi.mocked(api.providerRuntimes).mockResolvedValue([]);
    vi.mocked(api.providerOptionIssues).mockResolvedValue([]);
    const cfg: api.AppConfig = { ...testConfig, active_provider: 'mlx-vlm', active_runtime: '', provider_options: { 'mlx-vlm': {} } };
    render(<I18nProvider initialLocale="en"><ProviderOptions cfg={cfg} disabled={false} onChange={vi.fn()} onInvalid={vi.fn()} /></I18nProvider>);

    expect(await screen.findByLabelText(/^--kv-bits/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/^--kv-group-size/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show inactive options (1)' }));
    expect(screen.getByLabelText(/^--kv-group-size/)).toBeEnabled();
    expect(screen.getByText(/Inactive while --kv-bits/)).toBeVisible();
  });
});
