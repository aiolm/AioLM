import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '../../../shared/api';
import { IpcError } from '../../../shared/api/ipcError';
import { I18nProvider } from '../../../shared/i18n/i18n';
import { getTaskSnapshot, removeTask } from '../../../shared/state/taskRegistry';
import ProviderEnvironments from '../../runtimes/registration/ProviderEnvironments';
import { ProviderRuntimeControl } from './ProviderRuntimeControl';

vi.mock('../../../shared/api', async importOriginal => ({
  ...await importOriginal<typeof import('../../../shared/api')>(),
  providerCatalog: vi.fn(), providerRuntimes: vi.fn(), providerInstall: vi.fn(),
  onProviderInstallProgress: vi.fn(), rtCancel: vi.fn(), isNativeRuntimeAvailable: vi.fn(() => false),
}));

const mlx: api.ProviderDescription = {
  id: 'mlx-vlm', engine: 'mlx-vlm', server: 'mlx_vlm.server', managed_version: '0.7.6',
  availability: { supported: true, detail: '' }, options: [],
};
const metal: api.ProviderDescription = {
  id: 'vllm', engine: 'vllm-mlx', server: 'vllm', managed_version: '0.30.0', managed_variant: 'vllm-metal',
  availability: { supported: true, detail: '' }, options: [],
};
const installed: api.RuntimeInstance = {
  id: 'managed-0-7-6-synthetic', provider: 'mlx-vlm', engine: 'mlx-vlm', server: 'mlx_vlm.server', accelerator: 'metal',
  installation: 'managed', location: 'synthetic-runtime', available: true, problems: [], server_flags: [],
};

function control(provider: api.ProviderId, onChange = vi.fn()) {
  return <ProviderRuntimeControl cfg={{ active_provider: provider } as api.AppConfig} disabled={false}
    onProvider={vi.fn()} onChange={onChange} onReady={vi.fn()} />;
}

function renderControl(provider: api.ProviderId = 'mlx-vlm', onChange = vi.fn()) {
  render(<I18nProvider initialLocale="en">{control(provider, onChange)}</I18nProvider>);
  return onChange;
}

function deferInstallFailure() {
  let reject!: (cause: Error) => void;
  const pending = new Promise<api.PortableRuntimeManifest>((_, fail) => { reject = fail; });
  vi.mocked(api.providerInstall).mockReturnValue(pending);
  return reject;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.providerCatalog).mockResolvedValue([mlx]);
  vi.mocked(api.providerRuntimes).mockResolvedValue([]);
  vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(false);
});
afterEach(() => {
  cleanup();
  for (const task of getTaskSnapshot()) removeTask(task.id);
});

describe('installing a managed engine from the runtime step', () => {
  it('installs MLX with AioLM\'s own Python and selects the new runtime, without asking for an interpreter', async () => {
    vi.mocked(api.providerInstall).mockImplementation(async () => {
      vi.mocked(api.providerRuntimes).mockResolvedValue([installed]);
      return {} as api.PortableRuntimeManifest;
    });
    const onChange = renderControl();
    expect(await screen.findByText(/MLX is not installed yet/)).toBeVisible();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Install MLX 0.7.6' }));
    await waitFor(() => expect(api.providerInstall).toHaveBeenCalledExactlyOnceWith('mlx-vlm'));
    // The refreshed inventory replaces the install prompt with the new runtime.
    expect(await screen.findByText('mlx_vlm.server')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Install MLX 0.7.6' })).not.toBeInTheDocument();
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({ active_runtime: installed.id }));
  });

  it('keeps the failure readable and the install retryable', async () => {
    vi.mocked(api.providerInstall).mockRejectedValueOnce(new Error('Synthetic network failure'));
    renderControl();
    fireEvent.click(await screen.findByRole('button', { name: 'Install MLX 0.7.6' }));
    expect(await screen.findByText('Synthetic network failure')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Install MLX 0.7.6' })).toBeEnabled();
  });

  it('offers a fresh vllm-mlx install when a previous Mac runtime is unavailable', async () => {
    vi.mocked(api.providerCatalog).mockResolvedValue([metal]);
    const previous: api.RuntimeInstance = {
      ...installed, id: 'previous-metal', provider: 'vllm', engine: 'vllm-mlx', server: 'vllm',
      version: '0.30.0', variant: 'vllm-metal', plugin_version: '0.30.0', available: false, problems: ['Metal probe failed'],
    };
    vi.mocked(api.providerRuntimes).mockResolvedValue([previous]);
    vi.mocked(api.providerInstall).mockImplementation(async () => {
      vi.mocked(api.providerRuntimes).mockResolvedValue([previous, { ...previous, id: 'synthetic-metal', available: true, problems: [] }]);
      return { provider: 'vllm', id: 'synthetic-metal', kind: 'managed', python: 'synthetic-python' };
    });
    renderControl('vllm');
    expect(await screen.findByRole('radio', { name: 'vllm-mlx' })).toBeChecked();
    expect(screen.getByText('Metal probe failed')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Install vllm-mlx 0.30.0' }));
    await waitFor(() => expect(api.providerInstall).toHaveBeenCalledExactlyOnceWith('vllm'));
    expect(await screen.findByRole('radio', { name: /synthetic-metal/ })).toBeEnabled();
  });

  it.each(['model settings', 'runtime management'])('blocks duplicate vllm-mlx installs after leaving %s', async origin => {
    const fromSettings = origin === 'model settings';
    vi.mocked(api.providerCatalog).mockResolvedValue([metal]);
    const reject = deferInstallFailure();
    const screenFor = (settings: boolean) => <I18nProvider initialLocale="en">
      {settings ? control('vllm') : <ProviderEnvironments active provider="vllm" />}
    </I18nProvider>;
    const view = render(screenFor(fromSettings));
    const installButton = () => screen.findByRole('button', { name: 'Install vllm-mlx 0.30.0' });
    fireEvent.click(await installButton());

    try {
      view.rerender(screenFor(!fromSettings));
      const otherButton = await installButton();
      expect(otherButton).toBeDisabled();
      fireEvent.click(otherButton);
      if (fromSettings) {
        fireEvent.click(screen.getByText('Use a Python I installed myself'));
        fireEvent.change(screen.getByRole('textbox', { name: 'Python executable path' }), { target: { value: '/synthetic/python3' } });
        expect(screen.getByRole('button', { name: 'Install with this Python' })).toBeDisabled();
      }
      view.rerender(screenFor(fromSettings));
      const pending = await screen.findByRole('button', { name: /^(Install vllm-mlx|Installing vllm-mlx)/ });
      expect(pending).toBeDisabled();
      fireEvent.click(pending);
      expect(api.providerInstall).toHaveBeenCalledOnce();
    } finally {
      await act(async () => reject(new Error('Synthetic install failure')));
    }
    expect(await installButton()).toBeEnabled();
  });

  it('restores install progress after returning and keeps the button locked until cancellation completes', async () => {
    vi.mocked(api.providerCatalog).mockResolvedValue([metal]);
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    const stopListening = vi.fn();
    vi.mocked(api.onProviderInstallProgress).mockResolvedValue(stopListening);
    vi.mocked(api.rtCancel).mockResolvedValue(undefined);
    const reject = deferInstallFailure();
    const view = render(<I18nProvider initialLocale="en">{control('vllm')}</I18nProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Install vllm-mlx 0.30.0' }));

    try {
      view.rerender(<I18nProvider initialLocale="en"><div>Another screen</div></I18nProvider>);
      const listener = vi.mocked(api.onProviderInstallProgress).mock.calls[0]?.[0];
      expect(listener).toBeDefined();
      act(() => listener?.({ provider: 'vllm', id: 'synthetic-metal', phase: 'packages', line: 'Installing a wheel' }));
      expect(stopListening).not.toHaveBeenCalled();
      view.rerender(<I18nProvider initialLocale="en">{control('vllm')}</I18nProvider>);
      expect(await screen.findByText(/Installing a wheel/)).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(api.rtCancel).toHaveBeenCalledOnce();
      expect(screen.getByRole('button', { name: 'Installing vllm-mlx…' })).toBeDisabled();
    } finally {
      await act(async () => reject(new IpcError('cancelled', 'Synthetic cancellation')));
    }
    expect(await screen.findByRole('button', { name: 'Install vllm-mlx 0.30.0' })).toBeEnabled();
    expect(stopListening).toHaveBeenCalledOnce();
  });

  it('offers no install for an engine AioLM does not install itself', async () => {
    vi.mocked(api.providerCatalog).mockResolvedValue([{ ...mlx, managed_version: undefined }]);
    renderControl();
    expect(await screen.findByText(/No runtime is registered for this engine/)).toBeVisible();
    expect(screen.queryByRole('button', { name: /^Install/ })).not.toBeInTheDocument();
  });
});
