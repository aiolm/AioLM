import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useLayoutEffect, useRef } from 'react';
import { I18nProvider } from '@/shared/i18n/i18n';
import * as api from '@/shared/api';
import { testConfig } from '@/testing/appStore';
import RuntimeSelectionLabel from '@/shared/components/model/RuntimeSelectionLabel';
import { publishInstalledRuntimes, resetInstalledRuntimes } from '@/shared/runtime/installedRuntimes';
import { publishRuntimeCatalog } from '@/shared/api/providers';
import ExternalRuntimeRegistration from './components/registration/ExternalRuntimeRegistration';
import ProviderEnvironments from './components/registration/ProviderEnvironments';

vi.mock('@/shared/api', async importOriginal => ({
  ...await importOriginal<typeof import('@/shared/api')>(),
  isNativeRuntimeAvailable: () => true,
  providerCatalog: vi.fn(async () => []),
  providerRuntimes: vi.fn(async () => []),
  providerRemove: vi.fn(async () => undefined),
  runtimeAdapterRegister: vi.fn(),
  pickRuntimeAdapter: vi.fn(),
  rtCancel: vi.fn(),
  rtList: vi.fn(async () => []),
}));

const synthetic = (version: string): api.RuntimeInstance => ({
  provider: 'custom.synthetic', id: 'syn-1', engine: 'Synthetic engine', server: 'synthetic', version,
  accelerator: 'cpu', installation: 'external', location: 'synthetic', available: true, problems: [],
});
const customConfig = { ...testConfig, active_provider: 'custom.synthetic' as const, active_runtime: 'syn-1' };

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  resetInstalledRuntimes();
  publishRuntimeCatalog([]);
  vi.mocked(api.providerCatalog).mockResolvedValue([]);
});

describe('runtime labels follow the current inventory (U2)', () => {
  it.each(['serve llm', 'http://127.0.0.1:8123/v1'])('shows the automatic connection instead of probe metadata: %s', async connection_label => {
    const connected = {
      ...synthetic('OpenAI v1; binary version unknown'), provider: 'custom.auto-synthetic' as const,
      id: 'connection-opaque', connection_label, accelerator: 'unverified',
    };
    let completeCatalog!: (catalog: api.ProviderDescription[]) => void;
    const catalogReady = new Promise<api.ProviderDescription[]>(resolve => { completeCatalog = resolve; });
    vi.mocked(api.providerCatalog).mockImplementationOnce(async () => {
      const catalog = await catalogReady;
      publishRuntimeCatalog(catalog);
      return catalog;
    });
    vi.mocked(api.providerRuntimes).mockResolvedValue([connected]);
    render(<I18nProvider initialLocale="en">
      <p data-testid="selection"><RuntimeSelectionLabel config={{ ...customConfig, active_provider: connected.provider, active_runtime: connected.id }} /></p>
    </I18nProvider>);
    const selection = screen.getByTestId('selection');
    expect(selection).not.toHaveTextContent(connected.id);
    expect(selection).not.toHaveTextContent(connected.provider);
    await waitFor(() => expect(selection).toHaveTextContent(connection_label));
    expect(selection).not.toHaveTextContent(connected.provider);
    await act(async () => {
      completeCatalog([{ id: connected.provider, engine: 'Synthetic engine', server: 'synthetic', availability: { supported: true, detail: '' }, options: [] }]);
      await catalogReady;
    });
    await waitFor(() => expect(selection).toHaveTextContent('Synthetic engine'));
    expect(selection).not.toHaveTextContent(connected.id);
    expect(selection).not.toHaveTextContent(connected.version!);
    expect(selection).not.toHaveTextContent(connected.accelerator);
    expect(selection).not.toHaveTextContent('Registered installation');
  });

  it('names the re-registered runtime version, not the one read before re-registration', async () => {
    vi.mocked(api.providerRuntimes).mockResolvedValue([synthetic('synthetic-1.0')]);
    render(<I18nProvider initialLocale="en">
      <ExternalRuntimeRegistration locked={false} onRegistered={vi.fn()} onBusyChange={vi.fn()} />
      <p data-testid="selection"><RuntimeSelectionLabel config={customConfig} /></p>
    </I18nProvider>);
    await waitFor(() => expect(screen.getByTestId('selection')).toHaveTextContent('synthetic-1.0'));

    vi.mocked(api.providerRuntimes).mockResolvedValue([synthetic('1.1-cors')]);
    vi.mocked(api.runtimeAdapterRegister).mockResolvedValue({ engine_id: 'custom.synthetic', runtime_id: 'syn-1', display_name: 'Synthetic engine' });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'synthetic/runtime.json' } });
    fireEvent.click(screen.getByRole('button', { name: 'Probe & register' }));
    await waitFor(() => expect(screen.getByTestId('selection')).toHaveTextContent('1.1-cors'));
    expect(screen.getByTestId('selection')).not.toHaveTextContent('synthetic-1.0');
  });

  it('stops naming a removed runtime version', async () => {
    vi.mocked(api.providerCatalog).mockResolvedValue([{ id: 'custom.synthetic', engine: 'Synthetic engine', server: 'synthetic', availability: { supported: true, detail: '' }, options: [] }]);
    vi.mocked(api.providerRuntimes).mockResolvedValue([synthetic('synthetic-1.0')]);
    render(<I18nProvider initialLocale="en">
      <ProviderEnvironments active provider="custom.synthetic" />
      <p data-testid="selection"><RuntimeSelectionLabel config={customConfig} /></p>
    </I18nProvider>);
    await waitFor(() => expect(screen.getByTestId('selection')).toHaveTextContent('synthetic-1.0'));
    vi.mocked(api.providerRuntimes).mockResolvedValue([]);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(api.providerRemove).toHaveBeenCalledWith('custom.synthetic', 'syn-1'));
    await waitFor(() => expect(screen.getByTestId('selection')).not.toHaveTextContent('synthetic-1.0'));
  });

  it('never shows a superseded llama.cpp version while switching back to that engine', () => {
    const llamaConfig = { ...testConfig, active_provider: 'llama.cpp' as const, active_backend: 'cuda', active_build: 'b10638' };
    publishInstalledRuntimes([{ backend: 'cuda', build: 'b10638', dir: 'runtimes/cuda-b10638', size_mb: 1, version: { semver: '0.3.0-dev', build: 10638, commit: 'aaa' } }]);
    const seen: string[] = [];
    function Probe({ config }: { config: api.AppConfig }) {
      const ref = useRef<HTMLParagraphElement>(null);
      // Layout effects see every committed frame, including one later corrected by a passive effect.
      useLayoutEffect(() => { seen.push(ref.current?.textContent ?? ''); });
      return <p ref={ref}><RuntimeSelectionLabel config={config} /></p>;
    }
    const view = (config: api.AppConfig) => <I18nProvider initialLocale="en"><Probe config={config} /></I18nProvider>;
    const rendered = render(view(llamaConfig));
    rendered.rerender(view(customConfig));
    act(() => publishInstalledRuntimes([{ backend: 'cuda', build: 'b10638', dir: 'runtimes/cuda-b10638', size_mb: 1, version: { semver: '0.3.1', build: 10638, commit: 'bbb' } }]));
    seen.length = 0;
    rendered.rerender(view(llamaConfig));
    expect(seen.length).toBeGreaterThan(0);
    for (const text of seen) expect(text).not.toContain('0.3.0-dev');
    expect(seen.at(-1)).toContain('0.3.1');
  });

  it('asks the user to choose a llama.cpp runtime when active_backend is empty instead of inventing PATH', () => {
    const view = render(<I18nProvider initialLocale="en">
      <p data-testid="selection"><RuntimeSelectionLabel config={{ ...testConfig, active_provider: 'llama.cpp', active_backend: '', active_build: '' }} /></p>
    </I18nProvider>);
    expect(screen.getByTestId('selection')).toHaveTextContent('llama.cpp · Choose a runtime');
    expect(screen.getByTestId('selection')).not.toHaveTextContent('PATH');

    view.rerender(<I18nProvider initialLocale="en">
      <p data-testid="selection"><RuntimeSelectionLabel config={{ ...testConfig, active_provider: 'llama.cpp', active_backend: 'PATH', active_build: '' }} /></p>
    </I18nProvider>);
    expect(screen.getByTestId('selection')).toHaveTextContent('llama.cpp · PATH');
  });
});
