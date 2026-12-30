import { beforeEach, expect, it, vi } from 'vitest';
import * as api from '@/shared/api/index';
import type { GgufModel } from '@/shared/api/types';
import { rememberExecution } from '@/shared/state/modelExecutionState';
import { testConfig } from '@/testing/appStore';
import { engineForModel } from './modelEngine';

vi.mock('@/shared/api/index', async importOriginal => ({ ...await importOriginal<typeof import('@/shared/api/index')>(), providerRuntimes: vi.fn() }));

const media = { text: true, image: false, audio: false, video: false };
const model = (...providers: api.ProviderId[]): GgufModel => ({ name: 'Synthetic', path: 'models/synthetic', size_mb: 1, is_vision: false,
  compatibility: (['llama.cpp', ...providers] as const).map(provider => ({ provider, status: providers.includes(provider) ? 'supported' : 'unsupported', tasks: ['generate'], modalities: media, limitations: [], readiness: [], reasons: [], evidence: 'synthetic' })) });
const runtime = (provider: api.ProviderId): api.RuntimeInstance => ({ provider, id: 'build', engine: provider, server: 'synthetic', accelerator: 'cpu', installation: 'external', location: 'synthetic', available: true, problems: [] });
const entry = (id: api.ProviderId, engine: string): api.ProviderDescription => ({ id, engine, server: 'synthetic', availability: { supported: true, detail: '' }, options: [] });
const cfg = { ...testConfig, active_provider: 'llama.cpp' as const };

beforeEach(() => {
  localStorage.clear(); vi.clearAllMocks();
  api.publishRuntimeCatalog([entry('llama.cpp', 'llama.cpp'), entry('vllm', 'vLLM'), entry('mlx-vlm', 'MLX'), entry('custom.alpha', 'Alpha')]);
});

it('keeps the current engine when it can take the model, without looking up runtimes', () => {
  expect(engineForModel(cfg, model('custom.alpha', 'llama.cpp'))).toBe('llama.cpp');
  expect(engineForModel(cfg, model('vllm'))).toBe('vllm');
  expect(api.providerRuntimes).not.toHaveBeenCalled();
});

it('prefers an engine with a usable runtime over one AioLM merely knows how to install', async () => {
  vi.mocked(api.providerRuntimes).mockResolvedValue([runtime('custom.alpha'), { ...runtime('vllm'), available: false }]);
  expect(await engineForModel(cfg, model('vllm', 'custom.alpha'))).toBe('custom.alpha');
});

it('returns to the engine that last ran the model when several are usable', async () => {
  vi.mocked(api.providerRuntimes).mockResolvedValue([runtime('custom.alpha'), runtime('vllm')]);
  expect(await engineForModel(cfg, model('vllm', 'custom.alpha'))).toBe('custom.alpha');
  rememberExecution({ ...cfg, active_provider: 'vllm', active_model: 'models/synthetic' });
  expect(await engineForModel(cfg, model('vllm', 'custom.alpha'))).toBe('vllm');
});

it('still offers a loadable engine when runtimes cannot be read', async () => {
  vi.mocked(api.providerRuntimes).mockRejectedValue(new Error('Synthetic failure'));
  expect(await engineForModel(cfg, model('vllm', 'mlx-vlm'))).toBe('mlx-vlm');
});
