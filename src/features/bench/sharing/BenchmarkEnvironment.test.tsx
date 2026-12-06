import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { BenchmarkEnvironment } from './BenchmarkEnvironment';
import { I18nProvider } from '../../../shared/i18n/i18n';
import { testConfig } from '../../../testing/appStore';
import { rtProbe } from '../../../shared/api';
import type { AppConfig, DeviceReport, RuntimeCapabilities } from '../../../shared/api/types';
import { materializeProfileApplication, type SettingsProfileLibrary } from '../../../shared/config/settingsProfiles';
import * as api from '../../../shared/api';
import * as providers from '../../../shared/api/providers';
import { effectiveSchema, schemaOption } from '../../../testing/effectiveSchema';

vi.mock('../../../shared/api/transport', () => ({ isNativeRuntimeAvailable: () => true }));
vi.mock('../../../shared/api', async original => ({
  ...await original<typeof api>(), rtProbe: vi.fn(), providerCatalog: vi.fn(async () => []),
  providerRuntimes: vi.fn(async () => []), providerOptionSchema: vi.fn(),
}));
vi.mock('../../../shared/api/providers', async original => ({
  ...await original<typeof providers>(),
  providerCommandPreview: vi.fn(),
}));

const device: DeviceReport = {
  profile: { schema_version: 1, os: 'test', arch: 'x86_64', detection: 'fixture', fingerprint: 'synthetic',
    cpu: { name: 'Example CPU', physical_cores: 8, logical_cores: 16 },
    gpus: [{ stable_id: 'gpu-a', name: 'Example GPU A', vendor: 'amd', integrated: false, vram_mb: 8192 },
      { stable_id: 'gpu-b', name: 'Example GPU B', vendor: 'amd', integrated: false, vram_mb: 16384 }] },
  backends: [], system_memory_bytes: 64 * 1024 ** 3,
};
const cfg: AppConfig = { ...testConfig, active_backend: 'vulkan', ngl: 24, runtime_defaults: [],
  gpu: { gpu_ids: ['gpu-b'], main_gpu: 'gpu-b', split_mode: 'layer', tensor_split: [] } };
const capabilities = (backend = 'vulkan', devices: string[] = []): RuntimeCapabilities => ({
  backend, devices, diagnostics: [], server_help: '', build: 'b123', executable: 'test-runtime', state: 'available', version: '', flags: [],
});
const view = (config = cfg, report: DeviceReport | null = device) => <I18nProvider initialLocale="en"><BenchmarkEnvironment config={config}
  application={materializeProfileApplication(config, '', { id: 'example-profile', name: 'Example profile', scope: 'global', revision: 1, settings: {} })} device={report} runtimes={[]} active busy={false} /></I18nProvider>;
const term = (name: string) => within(screen.getByRole('region', { name: 'Execution environment' })).getByText(name).nextElementSibling!;
const disclosure = (name: string) => within(screen.getByRole('region', { name: 'Execution environment' })).getByText(name, { selector: 'summary' }).closest('details')!;

beforeEach(() => { vi.clearAllMocks(); vi.mocked(rtProbe).mockResolvedValue(capabilities()); });
afterEach(cleanup);

describe('benchmark execution environment', () => {
  it('masks sensitive and unverified options in an external engine environment', async () => {
    const credential = schemaOption({ key: 'credential', flag: '--credential', target: 'launch', group: 'engine', kind: { type: 'text' } });
    credential.sensitive = { certainty: 'documented', value: true };
    vi.mocked(api.providerOptionSchema).mockResolvedValue(effectiveSchema([], [credential]));
    // A real environment projection must verify its selected build, not infer
    // support from the names of saved values.
    const { container } = render(view({ ...cfg, active_provider: 'custom.bench', active_runtime: 'build',
      provider_options: { 'custom.bench': { credential: 'BENCH-PRIVATE', retired: 'BENCH-UNKNOWN' } } }));
    expect(container).not.toHaveTextContent('BENCH-PRIVATE');
    expect(container).not.toHaveTextContent('BENCH-UNKNOWN');
    fireEvent.click(within(disclosure('Key settings')).getByText('Key settings'));
    expect(await screen.findByText('--credential')).toBeVisible();
    expect(container).not.toHaveTextContent('BENCH-PRIVATE');
  });
  it.each(['vllm', 'mlx-vlm'] as const)('describes %s without native settings or native CPU placement leaking into the environment', async provider => {
    render(view({ ...cfg, active_provider: provider, active_runtime: '', active_backend: 'cpu', ngl: 0,
      provider_options: { [provider]: { max_tokens: 512 }, 'llama.cpp': { stale: 'native-only' } } }));
    expect(term('Inference engine')).toHaveTextContent(provider === 'vllm' ? 'vLLM' : 'MLX');
    expect(term('Runtime')).toHaveTextContent('Choose a runtime');
    expect(term('Maximum output tokens')).toHaveTextContent('Needs a compatibility check');
    expect(screen.queryByText('512')).not.toBeInTheDocument();
    expect(term('Selected GPU')).toHaveTextContent('Runtime selects the GPU at launch');
    expect(screen.queryByText('GPU layers')).not.toBeInTheDocument();
    expect(screen.queryByText('native-only')).not.toBeInTheDocument();
    await act(async () => {});
    expect(rtProbe).not.toHaveBeenCalled();
  });
  it('shows only selected hardware with physical capacities and profile settings', async () => {
    render(view());
    expect(term('Selected GPU')).toHaveTextContent('Example GPU B · 16.00 GiB VRAM');
    expect(screen.queryByText(/Example GPU A/)).not.toBeInTheDocument();
    expect(term('CPU / system RAM')).toHaveTextContent('8 Core / 16 Thread · 64.00 GiB RAM');
    expect(term('Profile')).toHaveTextContent('Example profile');
    expect(term('GPU layers')).toHaveTextContent('24');
    expect(term('CPU threads')).toHaveTextContent('Automatic');
    await waitFor(() => expect(rtProbe).toHaveBeenCalledWith('vulkan', 'b123'));
  });

  it('keeps launch options and hardware in closed disclosures apart from the visible identity', async () => {
    render(view());
    expect(term('Profile')).toBeVisible();
    const settings = disclosure('Key settings');
    const hardware = disclosure('Hardware');
    expect(settings).not.toHaveAttribute('open');
    expect(hardware).not.toHaveAttribute('open');
    expect(within(settings).getByText('GPU layers')).not.toBeVisible();
    expect(within(hardware).getByText(/Example CPU/)).not.toBeVisible();
    for (const label of ['GPU layers', 'CPU threads', 'Batch / microbatch', 'KV cache (K / V)', 'Flash Attention']) expect(settings).toHaveTextContent(label);
    expect(settings).not.toHaveTextContent('Example GPU B');
    expect(hardware).toHaveTextContent('Example GPU B · 16.00 GiB VRAM');
    expect(hardware).toHaveTextContent('Example CPU');
    expect(hardware).not.toHaveTextContent('GPU layers');
    fireEvent.click(within(settings).getByText('Key settings'));
    fireEvent.click(within(hardware).getByText('Hardware'));
    expect(within(settings).getByText('GPU layers')).toBeVisible();
    expect(within(hardware).getByText(/Example CPU/)).toBeVisible();
    await waitFor(() => expect(rtProbe).toHaveBeenCalled());
  });

  it('uses runtime device names and reported memory without equating runtime and OS indexes', async () => {
    vi.mocked(rtProbe).mockResolvedValue(capabilities('vulkan', ['Vulkan0: Example Runtime GPU (24576 MiB, 23000 MiB free)']));
    render(view({ ...cfg, gpu: { ...cfg.gpu!, gpu_ids: ['runtime:vulkan:Vulkan0'] } }));
    await waitFor(() => expect(term('Selected GPU')).toHaveTextContent('Vulkan0 · Example Runtime GPU · 24.00 GiB VRAM'));
    expect(term('Selected GPU')).not.toHaveTextContent('free');
    expect(term('Selected GPU')).not.toHaveTextContent('Example GPU A');
    expect(term('Selected GPU')).not.toHaveTextContent('runtime:vulkan:');
  });

  it('keeps unknown and automatic GPU selections distinct from installed adapters', async () => {
    const rendered = render(view({ ...cfg, gpu: { ...cfg.gpu!, gpu_ids: ['missing'] } }));
    await waitFor(() => expect(term('Selected GPU')).toHaveTextContent('Device specifications unavailable'));
    rendered.rerender(view({ ...cfg, gpu: { ...cfg.gpu!, gpu_ids: [] } }));
    expect(term('Selected GPU')).toHaveTextContent('Runtime selects the GPU at launch');
    expect(term('Selected GPU')).not.toHaveTextContent('Example GPU');
  });

  it('shows only the main GPU in single-device mode and honors the explicit draft device', async () => {
    vi.mocked(rtProbe).mockResolvedValue(capabilities('vulkan', ['Vulkan2: Example Draft GPU (8192 MiB)']));
    render(view({ ...cfg, spec_type: 'draft', spec_draft_device: 'Vulkan2',
      gpu: { ...cfg.gpu!, gpu_ids: ['gpu-a', 'gpu-b'], main_gpu: 'gpu-b', split_mode: 'single', draft_gpu_id: 'gpu-a' } }));
    await waitFor(() => expect(term('Selected GPU')).toHaveTextContent('Example Draft GPU · 8.00 GiB VRAM'));
    expect(term('Selected GPU')).toHaveTextContent('Example GPU B');
    expect(term('Selected GPU')).not.toHaveTextContent('Example GPU A');
    expect(term('Selected GPU')).toHaveTextContent('Draft');
  });

  it('keeps speculative modes without a draft file separate from CPU-only execution', async () => {
    const rendered = render(view({ ...cfg, ngl: 0, mmproj: '  ', spec_type: 'none' }));
    expect(term('Selected GPU')).toHaveTextContent('CPU only');
    rendered.rerender(view({ ...cfg, ngl: 0, spec_type: 'ngram-simple', spec_draft_model: '', spec_draft_device: 'none' }));
    expect(term('Selected GPU')).toHaveTextContent('Example GPU B');
    expect(term('Selected GPU')).toHaveTextContent('CPU only · Draft');
    await waitFor(() => expect(rtProbe).toHaveBeenCalled());
  });

  it('ignores raw aliases filtered by launch and does not show stale inherited values', async () => {
    render(view({ ...cfg, ngl: 0, threads: 6, cache_type_k: 'stale', runtime_defaults: ['cache_type_k'],
      server_args: ['--threads', '5', '-t=7', '--n-gpu-layers=48', '--device=Vulkan0'] }));
    expect(term('Selected GPU')).toHaveTextContent('CPU only');
    expect(term('GPU layers')).toHaveTextContent('0');
    expect(term('CPU threads')).toHaveTextContent('6');
    expect(term('KV cache (K / V)')).not.toHaveTextContent('stale');
    await waitFor(() => expect(rtProbe).toHaveBeenCalled());
  });

  it('drops an old runtime response after changing the selected backend', async () => {
    let resolveOld!: (value: RuntimeCapabilities) => void;
    vi.mocked(rtProbe).mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve; }))
      .mockResolvedValueOnce(capabilities('cuda', ['CUDA0: Example CUDA GPU (8192 MiB)']));
    const rendered = render(view({ ...cfg, gpu: { ...cfg.gpu!, gpu_ids: ['runtime:vulkan:Vulkan0'] } }));
    rendered.rerender(view({ ...cfg, active_backend: 'cuda', gpu: { ...cfg.gpu!, gpu_ids: ['runtime:cuda:CUDA0'] } }));
    await waitFor(() => expect(term('Selected GPU')).toHaveTextContent('Example CUDA GPU'));
    await act(async () => resolveOld(capabilities('vulkan', ['Vulkan0: Old GPU'])));
    expect(term('Selected GPU')).not.toHaveTextContent('Old GPU');
  });

  it('keeps command preview idle while closed and reveals direct/helper commands, formatting, copy and masking when opened', async () => {
    const agent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      const secretOption = schemaOption({ key: 'token', flag: '--token', target: 'launch', group: 'options', kind: { type: 'text' } });
      secretOption.sensitive = { certainty: 'verified', value: true };
      vi.mocked(api.providerOptionSchema).mockResolvedValue(effectiveSchema([], [secretOption]));
      vi.mocked(providers.providerCommandPreview)
        .mockRejectedValueOnce({ kind: 'validation', message: 'Synthetic benchmark preview failure' })
        .mockResolvedValueOnce({
          argv: [String.raw`C:\Synthetic\aiolm-helper.exe`, 'serve', '--', 'aiolm-auto-argv-v1', '{"version":1}'],
          engine_argv: [
            String.raw`C:\Synthetic\engine.exe`,
            'serve',
            '--model',
            String.raw`\\?\C:\한글 모델\synthetic.gguf`,
            '--token',
            'SYNTHETIC-SECRET',
            '--tag',
            '%ENV_TAG%',
          ],
          launch_blocked: 'selected model requires a fresh adapter probe',
        });

      const externalCfg: AppConfig = {
        ...cfg,
        active_provider: 'custom.auto-fedcba9876543210',
        active_runtime: 'connection-fedcba9876543210',
        provider_options: { 'custom.auto-fedcba9876543210': { token: 'SYNTHETIC-SECRET' } },
      };
      render(view(externalCfg));
      expect(providers.providerCommandPreview).not.toHaveBeenCalled();

      const previewDisclosure = disclosure('Command preview');
      expect(previewDisclosure).not.toHaveAttribute('open');
      fireEvent.click(within(previewDisclosure).getByText('Command preview'));
      await waitFor(() => expect(providers.providerCommandPreview).toHaveBeenCalledTimes(1));
      expect(await within(previewDisclosure).findByText('Synthetic benchmark preview failure')).toBeVisible();

      fireEvent.click(within(previewDisclosure).getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(providers.providerCommandPreview).toHaveBeenCalledTimes(2));

      const expectedPowerShell =
        "C:\\Synthetic\\engine.exe serve `\n"
        + "  --model 'C:\\한글 모델\\synthetic.gguf' `\n"
        + "  --token '•••' `\n"
        + "  --tag '%ENV_TAG%'";
      await waitFor(() => expect(previewDisclosure.querySelector('pre')?.textContent).toBe(expectedPowerShell));
      expect(previewDisclosure.textContent).not.toContain('\\\\?\\');
      expect(previewDisclosure.textContent).not.toContain('SYNTHETIC-SECRET');
      expect(within(previewDisclosure).getByText(/stand for hidden secret values/)).toBeVisible();
      expect(within(previewDisclosure).getByText(/Launch is still blocked: selected model requires a fresh adapter probe/)).toBeVisible();

      const multiline = within(previewDisclosure).getByRole('checkbox', { name: 'One option per line' });
      expect(multiline.closest('label')).toHaveClass('model-settings-command-check');
      fireEvent.click(multiline);
      expect(previewDisclosure.querySelector('pre')?.textContent).toBe(
        "C:\\Synthetic\\engine.exe serve --model 'C:\\한글 모델\\synthetic.gguf' --token '•••' --tag '%ENV_TAG%'",
      );

      fireEvent.click(within(previewDisclosure).getByRole('combobox', { name: 'Shown and copied as' }));
      fireEvent.click(screen.getByRole('option', { name: 'Windows argument quoting' }));
      expect(previewDisclosure.querySelector('pre')?.textContent).toBe(
        'C:\\Synthetic\\engine.exe serve --model "C:\\한글 모델\\synthetic.gguf" --token ••• --tag %ENV_TAG%',
      );
      expect(within(previewDisclosure).getByText(/can be replaced by the environment variable/)).toBeVisible();

      fireEvent.click(within(previewDisclosure).getByRole('combobox', { name: 'Command' }));
      fireEvent.click(screen.getByRole('option', { name: 'Command AioLM runs' }));
      expect(previewDisclosure.querySelector('pre')?.textContent).toBe(
        'C:\\Synthetic\\aiolm-helper.exe serve -- aiolm-auto-argv-v1 "{\\"version\\":1}"',
      );

      fireEvent.click(within(previewDisclosure).getByRole('button', { name: 'Copy command' }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith(
        'C:\\Synthetic\\aiolm-helper.exe serve -- aiolm-auto-argv-v1 "{\\"version\\":1}"',
      ));
      expect(await within(previewDisclosure).findByText('Copied')).toBeVisible();
    } finally {
      agent.mockRestore();
    }
  });

  it('shows a built-in llama.cpp preview as its single command without a command kind choice', async () => {
    vi.mocked(providers.providerCommandPreview).mockResolvedValueOnce({
      argv: ['/synthetic/llama-server', '--model', '/synthetic/model.gguf', '--port', '8080'],
    });
    render(view());
    const previewDisclosure = disclosure('Command preview');
    fireEvent.click(within(previewDisclosure).getByText('Command preview'));
    fireEvent.click(await within(previewDisclosure).findByRole('checkbox', { name: 'One option per line' }));
    expect(previewDisclosure.querySelector('pre')?.textContent).toContain('/synthetic/llama-server --model /synthetic/model.gguf --port 8080');
    expect(within(previewDisclosure).queryByRole('combobox', { name: 'Command' })).not.toBeInTheDocument();
    expect(within(previewDisclosure).getByRole('combobox', { name: 'Shown and copied as' })).toBeVisible();
  });

  it('prompts to choose a runtime in command preview when none is selected', async () => {
    render(view({ ...cfg, active_provider: 'vllm', active_runtime: '' }));
    const previewDisclosure = disclosure('Command preview');
    fireEvent.click(within(previewDisclosure).getByText('Command preview'));
    expect(await within(previewDisclosure).findByText('Choose a runtime')).toBeVisible();
    expect(providers.providerCommandPreview).not.toHaveBeenCalled();
  });

  it('shows app default 4096 for inherited ctx_size and Automatic only when ctx_size is explicitly 0', async () => {
    const rendered = render(view({ ...cfg, runtime_defaults: ['ctx_size', 'parallel'] }));
    await waitFor(() => expect(rtProbe).toHaveBeenCalled());
    expect(term('Context tokens')).toHaveTextContent('4096');
    expect(term('Context tokens')).toHaveTextContent('Default');
    expect(term('Context tokens')).not.toHaveTextContent('Automatic');
    expect(term('Server request capacity')).toHaveTextContent('-1');
    expect(term('Server request capacity')).toHaveTextContent('Default');

    rendered.rerender(view({ ...cfg, ctx_size: 0, parallel: 0, runtime_defaults: [] }));
    expect(term('Context tokens')).toHaveTextContent('Automatic');
    expect(term('Server request capacity')).toHaveTextContent('Automatic');
  });

  it('shows a benchmark override badge only when temporary overrides differ from the profile', async () => {
    const application = materializeProfileApplication(cfg, '', { id: 'example-profile', name: 'Example profile', scope: 'global', revision: 1, settings: {} });
    const rendered = render(
      <I18nProvider initialLocale="en">
        <BenchmarkEnvironment config={cfg} application={application} temporary={false} device={device} runtimes={[]} active busy={false} />
      </I18nProvider>,
    );
    expect(term('Profile')).toHaveTextContent('Example profile');
    expect(within(term('Profile') as HTMLElement).queryByText('Benchmark override')).not.toBeInTheDocument();

    rendered.rerender(
      <I18nProvider initialLocale="en">
        <BenchmarkEnvironment config={cfg} application={application} temporary device={device} runtimes={[]} active busy={false} />
      </I18nProvider>,
    );
    expect(term('Profile')).toHaveTextContent('Example profile');
    expect(within(term('Profile') as HTMLElement).getByText('Benchmark override')).toBeVisible();
    await waitFor(() => expect(rtProbe).toHaveBeenCalled());
  });

  it('lets users switch between profiles of the active engine only and disables while busy', async () => {
    const library: SettingsProfileLibrary = {
      version: 1,
      revision: 1,
      default_profile_id: 'profile-fast',
      legacy_imported: true,
      applied: {},
      entries: [
        {
          id: 'profile-fast',
          provider: 'llama.cpp',
          name: 'Fast llama',
          scope: 'global',
          revision: 1,
          settings: { ngl: 32 },
        },
        {
          id: 'profile-balanced',
          provider: 'llama.cpp',
          name: 'Balanced llama',
          scope: 'global',
          revision: 1,
          settings: { ngl: 16 },
        },
        {
          id: 'profile-vllm-only',
          provider: 'vllm',
          name: 'vLLM Profile',
          scope: 'global',
          revision: 1,
          settings: { provider_options: { vllm: {} } },
        },
      ],
    };
    const configWithProfiles: AppConfig = { ...cfg, settings_profiles: library };
    const application = materializeProfileApplication(configWithProfiles, '', library.entries[0]!);
    const onSelectProfile = vi.fn();

    const rendered = render(
      <I18nProvider initialLocale="en">
        <BenchmarkEnvironment
          config={configWithProfiles}
          application={application}
          temporary={false}
          device={device}
          runtimes={[]}
          active
          busy={false}
          onSelectProfile={onSelectProfile}
        />
      </I18nProvider>,
    );

    const select = screen.getByRole('combobox', { name: 'Profile' });
    expect(select).toHaveTextContent('Fast llama');
    fireEvent.click(select);
    expect(await screen.findByRole('option', { name: 'Fast llama' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Balanced llama' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'vLLM Profile' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('option', { name: 'Balanced llama' }));
    expect(onSelectProfile).toHaveBeenCalledExactlyOnceWith('profile-balanced');

    rendered.rerender(
      <I18nProvider initialLocale="en">
        <BenchmarkEnvironment
          config={configWithProfiles}
          application={application}
          temporary
          device={device}
          runtimes={[]}
          active
          busy={false}
          onSelectProfile={onSelectProfile}
        />
      </I18nProvider>,
    );
    expect(within(term('Profile') as HTMLElement).getByText('Benchmark override')).toBeVisible();
    fireEvent.click(screen.getByRole('combobox', { name: 'Profile' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Fast llama' }));
    expect(onSelectProfile).toHaveBeenLastCalledWith('profile-fast');

    rendered.rerender(
      <I18nProvider initialLocale="en">
        <BenchmarkEnvironment
          config={configWithProfiles}
          application={application}
          temporary={false}
          device={device}
          runtimes={[]}
          active
          busy
          onSelectProfile={onSelectProfile}
        />
      </I18nProvider>,
    );
    expect(screen.getByRole('combobox', { name: 'Profile' })).toBeDisabled();
    await waitFor(() => expect(rtProbe).toHaveBeenCalled());
  });
});
