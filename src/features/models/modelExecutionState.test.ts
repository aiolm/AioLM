import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testConfig } from '../../testing/appStore';
import { executionSnapshot, rememberExecution, restoreExecution, previewExecution, savedExecution, MODEL_EXECUTION_KEY } from './modelExecutionState';
import { captureProfile, emptyProfileLibrary, materializeProfileApplication, profileTargetKey } from '../../shared/config/settingsProfiles';

describe('model execution memory', () => {
  beforeEach(() => localStorage.clear());
  it('restores model sampling and bindings while preserving the selected runtime', () => {
    const a = { ...testConfig, active_model: 'C:\\models\\A.gguf', active_backend: 'vulkan', active_build: 'b77', ctx_size: 8192, temperature: 0.4, runtime_defaults: ['top_k'], mmproj: 'a-vision.gguf', lora_adapters: [{ path: 'a-lora.gguf', scale: 0.5, enabled: true }] };
    const b = { ...testConfig, active_model: 'C:/models/b.gguf', ctx_size: 2048, temperature: 1.2 };
    rememberExecution(a); rememberExecution(b);
    expect(restoreExecution(b, 'c:/models/a.gguf')).toMatchObject({ ctx_size: 8192, temperature: 0.4, runtime_defaults: ['top_k'], mmproj: 'a-vision.gguf', lora_adapters: a.lora_adapters });
    expect(restoreExecution(a, b.active_model)).toMatchObject({ ctx_size: 2048, temperature: 1.2, mmproj: '', lora_adapters: [] });
  });
  it('restores separate execution settings for POSIX files differing only by case', () => {
    const upper = { ...testConfig, active_model: '/models/Example.gguf', temperature: 0.2, mmproj: '/models/Upper.gguf' };
    const lower = { ...testConfig, active_model: '/models/example.gguf', temperature: 0.8, mmproj: '/models/Lower.gguf' };
    rememberExecution(upper); rememberExecution(lower);
    expect(restoreExecution(lower, upper.active_model)).toMatchObject({ temperature: 0.2, mmproj: upper.mmproj });
    expect(restoreExecution(upper, lower.active_model)).toMatchObject({ temperature: 0.8, mmproj: lower.mmproj });
  });
  it('restores a legacy path from the same cache version used for the preferred lookup', () => {
    const remembered = { ...testConfig, active_model: '/models/Example.gguf', temperature: 0.25, mmproj: '/models/Projector.gguf' };
    rememberExecution(remembered);
    const raw = localStorage.getItem(MODEL_EXECUTION_KEY)!;
    const replacement = JSON.stringify({ version: 1, models: {} });
    const prototype: { getItem: (this: Storage, key: string) => string | null } = Storage.prototype;
    const get = prototype.getItem;
    let reads = 0;
    const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key) {
      return key === MODEL_EXECUTION_KEY ? (reads++ === 0 ? raw : replacement) : get.call(this, key);
    });
    try {
      expect(restoreExecution({ ...testConfig, active_model: '/models/Other.gguf' }, remembered.active_model))
        .toMatchObject({ active_model: remembered.active_model, temperature: 0.25, mmproj: remembered.mmproj });
      expect(reads).toBe(1);
    } finally { read.mockRestore(); }
    expect(localStorage.getItem(MODEL_EXECUTION_KEY)).toBe(raw);
  });
  it('prefers a raw profile key over the legacy identity without changing either entry', () => {
    const path = '/models/Example.gguf';
    const raw = JSON.stringify({ version: 1, models: {
      [profileTargetKey(path)]: { temperature: 0.3, mmproj: '/models/Preferred.gguf' },
      [path]: { temperature: 0.8, mmproj: '/models/Legacy.gguf' },
    } });
    localStorage.setItem(MODEL_EXECUTION_KEY, raw);
    expect(restoreExecution({ ...testConfig, active_model: '/models/Other.gguf' }, path))
      .toMatchObject({ temperature: 0.3, mmproj: '/models/Preferred.gguf' });
    expect(localStorage.getItem(MODEL_EXECUTION_KEY)).toBe(raw);
  });
  it('keeps external provider cache lookup separate from legacy llama identities', () => {
    const path = '/models/Example.gguf';
    const raw = JSON.stringify({ version: 1, models: {
      [profileTargetKey(path, 'default', 'vllm')]: { provider_options: { vllm: { max_model_len: 8192 } } },
      [path]: { temperature: 0.8, provider_options: { vllm: { max_model_len: 1024 } } },
    } });
    localStorage.setItem(MODEL_EXECUTION_KEY, raw);
    const cfg = { ...testConfig, active_provider: 'vllm' as const, active_model: '/models/Other.gguf', provider_options: { vllm: { max_model_len: 4096 } } };
    expect(restoreExecution(cfg, path).provider_options).toEqual({ vllm: { max_model_len: 8192 } });
    expect(restoreExecution(cfg, '/models/Unseen.gguf').provider_options).toEqual(cfg.provider_options);
    expect(localStorage.getItem(MODEL_EXECUTION_KEY)).toBe(raw);
  });
  it('surfaces malformed or unavailable cache data when no applied snapshot exists', () => {
    localStorage.setItem(MODEL_EXECUTION_KEY, '{invalid');
    expect(() => restoreExecution({ ...testConfig, active_model: 'current.gguf' }, 'other.gguf')).toThrow();
    expect(localStorage.getItem(MODEL_EXECUTION_KEY)).toBe('{invalid');
    const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('Cache unavailable'); });
    try {
      expect(() => restoreExecution({ ...testConfig, active_model: 'current.gguf' }, 'other.gguf')).toThrow('Cache unavailable');
    } finally { read.mockRestore(); }
  });
  it('restores an applied snapshot independently of changed profile originals and stale local memory', () => {
    const a = { ...testConfig, active_model: 'a.gguf', temperature: 0.2 };
    const original = captureProfile(a, 'Brief', 'global', 'Saved prompt');
    const library = { ...emptyProfileLibrary(), revision: 1, entries: [{ ...original, settings: { temperature: 0.9 } }], applied: { [profileTargetKey(a.active_model)]: materializeProfileApplication(a, 'Saved prompt', original) } };
    rememberExecution({ ...a, temperature: 1.2 });
    const cfg = { ...testConfig, settings_profiles: library };
    expect(restoreExecution(cfg, 'a.gguf').temperature).toBe(0.2);
    const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('Cache unavailable'); });
    try { expect(previewExecution(cfg, 'a.gguf').temperature).toBe(0.2); } finally { read.mockRestore(); }
  });
  it('does not restore app settings, ports, sessions or credentials from a snapshot', () => {
    const input = { ...testConfig, api_key: 'secret', server_args: ['--api-key', 'private', '--threads', '4'] };
    const captured = executionSnapshot(input);
    expect(captured).not.toHaveProperty('api_key'); expect(captured).not.toHaveProperty('models_dir'); expect(captured).not.toHaveProperty('port'); expect(captured).not.toHaveProperty('sessions');
    expect(captured.server_args).toEqual([]);
    localStorage.setItem(MODEL_EXECUTION_KEY, JSON.stringify({ version: 1, models: { 'a.gguf': { ...captured, port: 9999, api_key: 'injected' } } }));
    expect(restoreExecution(testConfig, 'a.gguf')).not.toHaveProperty('api_key');
    expect(restoreExecution(testConfig, 'a.gguf')).not.toHaveProperty('port');
  });
  it('uses the current model settings when an older applied snapshot still exists', () => {
    const application = materializeProfileApplication({ ...testConfig, temperature: 0.2 }, 'Saved', captureProfile(testConfig, 'Saved', 'model', 'Saved'));
    const cfg = { ...testConfig, temperature: 0.7, settings_profiles: { ...emptyProfileLibrary(), applied: { [profileTargetKey(testConfig.active_model)]: application } } };
    expect(restoreExecution(cfg, testConfig.active_model).temperature).toBe(0.7);
  });
  it('does not consult legacy profile selections for a model without saved settings', () => {
    localStorage.setItem('aiolm-model-profiles', '{invalid');
    expect(restoreExecution({ ...testConfig, temperature: 0.6 }, 'new.gguf').temperature).toBe(0.6);
  });
  it('previews an unseen model without copying another model sidecars or writing memory', () => {
    const a = { ...testConfig, active_model: 'a.gguf', mmproj: 'a-projector.gguf', spec_type: 'draft', spec_draft_model: 'a-draft.gguf', lora_adapters: [{ path: 'a-adapter.gguf', scale: 1, enabled: true }] };
    const before = localStorage.length;
    expect(previewExecution(a, 'b.gguf')).toMatchObject({ active_model: 'b.gguf', mmproj: '', spec_draft_model: '', spec_type: 'none', lora_adapters: [] });
    expect(localStorage.length).toBe(before);
    rememberExecution({ ...a, active_model: 'b.gguf', mmproj: 'b-projector.gguf' });
    expect(previewExecution(a, 'b.gguf').mmproj).toBe('b-projector.gguf');
  });
  it('reads savedExecution from applied profile snapshots first, then local memory, or returns undefined for unseen models', () => {
    const remembered = { ...testConfig, active_model: 'models/b.gguf', ctx_size: 16384, mmproj: 'models/b-local.gguf' };
    expect(savedExecution(testConfig, 'models/unseen.gguf')).toBeUndefined();
    rememberExecution(remembered);
    expect(savedExecution(testConfig, 'models/unseen.gguf')).toBeUndefined();
    expect(savedExecution(testConfig, 'models/b.gguf')).toMatchObject({ ctx_size: 16384, mmproj: 'models/b-local.gguf' });
    const profile = captureProfile({ ...testConfig, ctx_size: 32768, mmproj: 'models/b-applied.gguf' }, 'Saved', 'global', '');
    const withApplied = {
      ...testConfig,
      settings_profiles: {
        ...emptyProfileLibrary(),
        entries: [profile],
        applied: { [profileTargetKey('models/b.gguf')]: materializeProfileApplication({ ...testConfig, active_model: 'models/b.gguf', ctx_size: 32768, mmproj: 'models/b-applied.gguf' }, '', profile) },
      },
    };
    const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('Cache unavailable'); });
    try {
      expect(savedExecution(withApplied, 'models/b.gguf')).toMatchObject({ ctx_size: 32768, mmproj: 'models/b-applied.gguf' });
    } finally { read.mockRestore(); }
  });
});
