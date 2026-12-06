// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { testConfig } from '../../testing/appStore';
import { defined } from '../../testing/assertDefined';
import {
  applySettingsProfile, canDeleteSettingsProfile, captureProfile, defaultSettingsProfile, deleteSettingsProfile, emptyProfileLibrary, ensureProfileLibrary, materializeProfileApplication,
  changedSettings, defaultSettingsProfileEntry, MODEL_PROFILE_KEYS, profileMatches, profileTargetKey, setDefaultSettingsProfile, settingsEqual, settingsSnapshot, type SettingsProfile,
} from './settingsProfiles';

describe('settings profiles', () => {
  it('keeps native runtime options through profile capture and application without other engines or an empty legacy map', () => {
    expect(captureProfile(testConfig, 'Legacy', 'global', '').settings.provider_options).toBeUndefined();
    const cfg = { ...testConfig, provider_options: { 'llama.cpp': { fresh: '한글 value' }, vllm: { max_model_len: 8192 } } };
    const profile = captureProfile(cfg, 'Native', 'global', '');
    expect(profile.settings.provider_options).toEqual({ 'llama.cpp': { fresh: '한글 value' } });
    const restored = applySettingsProfile(testConfig, profile);
    expect(restored.provider_options).toEqual({ 'llama.cpp': { fresh: '한글 value' } });
  });
  it.each(['llama.cpp', 'vllm', 'mlx-vlm'] as const)('promotes legacy %s model profiles without changing saved values or application revisions', provider => {
    const cfg = { ...testConfig, active_provider: provider, active_model: '/synthetic/old-model', active_runtime: 'runtime-current',
      provider_options: { [provider]: { temperature: 0.23 } } };
    const captured = captureProfile(cfg, 'Saved model profile', 'global', 'Keep this prompt');
    const legacy: SettingsProfile = { ...captured, scope: 'model', model_key: profileTargetKey(cfg.active_model),
      source_id: 'former-source', source_scope: 'global', revision: 8 };
    const application = materializeProfileApplication(cfg, 'Saved application prompt', legacy);
    const source = { ...emptyProfileLibrary(), revision: 12, entries: [legacy], applied: { [profileTargetKey(cfg.active_model, 'default', provider)]: application } };
    const before = structuredClone(source);
    const library = ensureProfileLibrary(source);
    const promoted = library.entries.find(entry => entry.id === legacy.id)!;
    expect(promoted).toMatchObject({ id: legacy.id, name: legacy.name, provider, scope: 'global', revision: 8,
      settings: legacy.settings, system_prompt: legacy.system_prompt });
    for (const key of ['model_key', 'source_id', 'source_scope']) expect(promoted).not.toHaveProperty(key);
    expect(library.applied).toEqual(before.applied);
    expect(library.revision).toBe(12);
    expect(source).toEqual(before);
    expect(ensureProfileLibrary(library)).toBe(library);
    const next = { ...cfg, active_model: '/synthetic/new-model', active_runtime: 'runtime-other' };
    expect(applySettingsProfile(next, promoted)).toMatchObject({ active_model: next.active_model, active_runtime: next.active_runtime });
    const foreign = provider === 'vllm' ? 'mlx-vlm' : 'vllm';
    expect(() => applySettingsProfile({ ...next, active_provider: foreign }, promoted)).toThrow('another runtime provider');
  });
  it('repairs independent defaults when a Python-only library occupies the legacy default id', () => {
    const python: SettingsProfile = { id: 'profile-default', provider: 'vllm', name: 'Saved engine profile', scope: 'global', revision: 7,
      settings: { provider_options: { vllm: { max_model_len: 8192 } } }, system_prompt: 'Keep this prompt' };
    const source = { ...emptyProfileLibrary(), entries: [python], default_profile_id: python.id, provider_defaults: { vllm: python.id } };
    const normalized = ensureProfileLibrary(source);
    expect(defaultSettingsProfileEntry(normalized, 'vllm')).toEqual(python);
    expect(defaultSettingsProfileEntry(normalized, 'llama.cpp')).toMatchObject({ provider: 'llama.cpp', id: 'profile-default-2' });
    expect(defaultSettingsProfileEntry(normalized, 'mlx-vlm').provider).toBe('mlx-vlm');
    expect(normalized.default_profile_id).toBe('profile-default-2');
    expect(source.entries).toEqual([python]);
    expect(ensureProfileLibrary(normalized)).toBe(normalized);
  });
  it('keeps an empty migration container and normalizes model identities independently of session identities', () => {
    expect(emptyProfileLibrary()).toEqual({ version: 1, revision: 0, entries: [], applied: {}, legacy_imported: false });
    expect(profileTargetKey('C:\\Models\\Example.gguf')).toBe('model:c:/models/example.gguf');
    expect(profileTargetKey('models/a.gguf', 'saved-session')).toBe('session:saved-session');
    expect(emptyProfileLibrary().entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')).not.toBe(emptyProfileLibrary().entries);
  });

  it('initializes one independent Default profile using only runtime defaults', () => {
    const seeded = ensureProfileLibrary(emptyProfileLibrary());
    expect(seeded.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')).toEqual([defaultSettingsProfile()]);
    expect(seeded.default_profile_id).toBe(defaultSettingsProfile().id);
    const profile = defined(seeded.entries.find(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp'));
    expect(profile.settings.runtime_defaults).toContain('temperature');
    expect(profile.settings).not.toHaveProperty('active_model');
    expect(profile.settings).not.toHaveProperty('active_build');
    expect(profile.settings).not.toHaveProperty('gpu');
    expect(ensureProfileLibrary(seeded)).toBe(seeded);
    defined(defined(seeded.entries[0]).settings.runtime_defaults).push('synthetic');
    expect(defaultSettingsProfile().settings.runtime_defaults).not.toContain('synthetic');
  });

  it('keeps POSIX model case and literal backslashes while preserving Windows identities', () => {
    expect(profileTargetKey('/models/A.gguf')).not.toBe(profileTargetKey('/models/a.gguf'));
    expect(profileTargetKey('/models/a\\b.gguf')).not.toBe(profileTargetKey('/models/a/b.gguf'));
    expect(profileTargetKey('C:\\Models\\Example.gguf')).toBe(profileTargetKey('c:/models/example.gguf'));
    expect(profileTargetKey('\\\\?\\UNC\\Server\\Models\\A.gguf')).toBe(profileTargetKey('//server/models/a.gguf'));
  });

  it('migrates folded POSIX keys from saved model spelling without changing snapshots or revisions', () => {
    const cfg = { ...testConfig, active_model: '/models/Example.gguf', temperature: 0.23 };
    const profile = captureProfile(cfg, 'Saved', 'model', 'Keep this prompt');
    const application = materializeProfileApplication(cfg, 'Saved prompt', profile);
    const source = { ...emptyProfileLibrary(), revision: 7, default_profile_id: 'profile-default',
      entries: [defaultSettingsProfile(), { ...profile, model_key: 'model:/models/example.gguf' }],
      applied: { 'model:/models/example.gguf': application, 'session:kept': application } };
    const before = structuredClone(source);
    const migrated = ensureProfileLibrary(source);
    expect(migrated.applied).toEqual({ 'model:/models/Example.gguf': application, 'session:kept': application });
    expect(migrated.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')[1]).toEqual(profile);
    expect(migrated.revision).toBe(7);
    expect(ensureProfileLibrary(migrated)).toBe(migrated);
    expect(source).toEqual(before);
  });

  it('refuses ambiguous migration collisions instead of overwriting saved model settings', () => {
    const cfg = { ...testConfig, active_model: '/models/Example.gguf' };
    const profile = captureProfile(cfg, 'Saved', 'model', '');
    const application = materializeProfileApplication(cfg, '', profile);
    const source = { ...emptyProfileLibrary(), entries: [defaultSettingsProfile(), profile], applied: {
      'model:/models/example.gguf': application,
      'model:/models/Example.gguf': { ...application, system_prompt: 'Different' },
    } };
    expect(() => ensureProfileLibrary(source)).toThrow('Conflicting saved settings');
    expect(Object.keys(source.applied)).toHaveLength(2);
  });

  it('protects only the designated default even when it has internal model copies', () => {
    const source = defaultSettingsProfile();
    const copy = { ...captureProfile(testConfig, 'Default', 'model', ''), source_id: source.id, source_scope: 'global' as const };
    const library = { ...emptyProfileLibrary(), entries: [source, copy] };
    expect(canDeleteSettingsProfile(library, source.id)).toBe(false);
    expect(() => deleteSettingsProfile(library, source.id)).toThrow('default profile cannot be deleted');
    expect(canDeleteSettingsProfile(library, copy.id)).toBe(true);
    expect(library.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')).toEqual([source, copy]);
    expect(canDeleteSettingsProfile(library, 'missing')).toBe(false);
  });

  it('reassigns affected model and session snapshots to the default when deleting an assigned source', () => {
    const source = defaultSettingsProfile();
    const copy = { ...captureProfile(testConfig, 'Default', 'model', ''), source_id: source.id, source_scope: 'global' as const };
    const other = captureProfile({ ...testConfig, temperature: 0.25 }, 'Keep', 'global', 'Default prompt');
    const application = materializeProfileApplication(testConfig, 'Applied prompt', copy);
    const session = materializeProfileApplication({ ...testConfig, active_model: 'other.gguf', mmproj: 'session-projector.gguf' }, 'Session prompt', source);
    const library = { ...emptyProfileLibrary(), default_profile_id: other.id, entries: [source, copy, other],
      applied: { current: application, 'session:saved': session, untouched: materializeProfileApplication(testConfig, 'Keep prompt', other) } };
    expect(canDeleteSettingsProfile(library, source.id)).toBe(true);
    expect(canDeleteSettingsProfile(library, copy.id)).toBe(true);
    const next = deleteSettingsProfile(library, source.id);
    expect(next.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp').map(profile => profile.id)).toEqual([copy.id, other.id]);
    expect(next.applied.current).toEqual(application);
    expect(next.applied['session:saved']).toMatchObject({ model: 'other.gguf', profile_id: other.id, system_prompt: 'Default prompt',
      settings: { temperature: 0.25, mmproj: other.settings.mmproj } });
    expect(next.applied.untouched).toEqual(library.applied.untouched);
    expect(library.applied.current).toEqual(application);
    expect(library.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')).toHaveLength(3);
    expect(canDeleteSettingsProfile(next, other.id)).toBe(false);
  });

  const deletionFixture = (provider: 'llama.cpp' | 'vllm' | 'custom.synthetic') => {
    const fallbackOptions = { synthetic_extra: { items: ['끝', 'first', '끝'], enabled: false, count: 0 } };
    const fallback: SettingsProfile = { provider, id: 'synthetic-fallback', name: 'Fallback', scope: 'global', revision: 7,
      legacy: true, coverage: ['provider_options', 'request_timeout_seconds', 'sleep_idle_seconds'],
      legacy_runtime: { active_runtime: 'synthetic-history', synthetic_extra: { retained: ['second', 'first'] } },
      settings: { provider_options: { [provider]: fallbackOptions }, request_timeout_seconds: 17, sleep_idle_seconds: 0 },
      system_prompt: '  Fallback prompt\n' };
    const discarded: SettingsProfile = { ...fallback, id: 'synthetic-discarded', name: 'Discarded', revision: 3 };
    const cfg = { ...structuredClone(testConfig), active_provider: provider, runtime_defaults: [],
      gpu: { gpu_ids: [], main_gpu: null, split_mode: 'none' as const, tensor_split: [], draft_gpu_id: null },
      provider_options: { [provider]: { synthetic_extra: { items: ['old'] } } } };
    const affected = [profileTargetKey('/synthetic/model-0', 'default', provider), 'session:first',
      profileTargetKey('/synthetic/model-2', 'default', provider), 'session:second'];
    const applications = Object.fromEntries(affected.map((key, index) => [key,
      materializeProfileApplication({ ...cfg, active_model: `/synthetic/model-${index}` }, `Saved prompt ${index}`, discarded)]));
    const library = ensureProfileLibrary({ ...emptyProfileLibrary(), revision: 11,
      entries: provider === 'llama.cpp' ? [discarded, fallback] : [discarded, defaultSettingsProfile(), fallback],
      default_profile_id: provider === 'llama.cpp' ? fallback.id : defaultSettingsProfile().id,
      provider_defaults: { [provider]: fallback.id }, provider_recent: { [provider]: discarded.id },
      applied: { ...applications, untouched: materializeProfileApplication(cfg, 'Keep prompt', fallback) } });
    return { provider, library, discarded, fallback, fallbackOptions, affected };
  };

  it.each(['llama.cpp', 'vllm', 'custom.synthetic'] as const)('preserves complete %s deletion results and independent target snapshots', provider => {
    const { library, discarded, fallback, fallbackOptions, affected } = deletionFixture(provider);
    const before = structuredClone(library);
    const expectedApplications = Object.fromEntries(Object.entries(before.applied).map(([key, application]): [string, unknown] => affected.includes(key)
      ? [key, { model: application.model, provider, profile_id: fallback.id, profile_name: fallback.name, profile_revision: fallback.revision,
        settings: { ...application.settings, provider_options: { [provider]: fallbackOptions }, request_timeout_seconds: 17, sleep_idle_seconds: 0 },
        system_prompt: '  Fallback prompt\n' }]
      : [key, application]));
    const next = deleteSettingsProfile(library, discarded.id);
    expect(next).toEqual({ ...before, entries: before.entries.filter(entry => entry.id !== discarded.id),
      applied: expectedApplications, provider_recent: {} });
    expect(Object.keys(next.applied)).toEqual(Object.keys(before.applied));
    expect(next.entries.map(entry => entry.id)).toEqual(before.entries.filter(entry => entry.id !== discarded.id).map(entry => entry.id));
    expect(library).toEqual(before);
    expect(next.applied.untouched).toBe(library.applied.untouched);
    const first = defined(defined(next.applied[defined(affected[0])]).settings.provider_options)[provider] as typeof fallbackOptions;
    const second = defined(defined(next.applied[defined(affected[1])]).settings.provider_options)[provider] as typeof fallbackOptions;
    expect(first).not.toBe(second);
    first.synthetic_extra.items.push('output-only');
    expect(second).toEqual(fallbackOptions);
    expect(library).toEqual(before);

    const latestFallback = library.entries.find(entry => entry.id === fallback.id)!;
    const latestOptions = latestFallback.settings.provider_options![provider] as typeof fallbackOptions;
    latestOptions.synthetic_extra.items.push('fresh-input');
    latestFallback.revision += 1;
    latestFallback.system_prompt = 'Fresh prompt';
    const fresh = deleteSettingsProfile(library, discarded.id);
    expect(fresh.applied[defined(affected[0])]).toMatchObject({ profile_revision: 8, system_prompt: 'Fresh prompt',
      settings: { provider_options: { [provider]: { synthetic_extra: { items: ['끝', 'first', '끝', 'fresh-input'] } } } } });
  });

  it('keeps per-provider fallback synthesis for plain legacy applications whose provider has no entries', () => {
    const { library, discarded } = deletionFixture('llama.cpp');
    const provider = 'custom.missing' as const;
    const saved = { provider, model: '/synthetic/missing', profile_id: discarded.id, profile_name: discarded.name,
      profile_revision: discarded.revision, system_prompt: 'Saved prompt',
      settings: { provider_options: { [provider]: { synthetic_extra: ['old'] } }, request_timeout_seconds: 31, sleep_idle_seconds: -1 } };
    library.applied['session:missing-first'] = saved;
    library.applied['session:missing-second'] = { ...structuredClone(saved), model: '/synthetic/missing-second' };
    library.applied.anonymous = { ...structuredClone(saved), profile_id: undefined };
    const before = structuredClone(library);
    const next = deleteSettingsProfile(library, discarded.id);
    for (const key of ['session:missing-first', 'session:missing-second']) {
      expect(next.applied[key]).toEqual({ model: defined(before.applied[key]).model, provider,
        profile_id: 'profile-default-custom.missing', profile_name: 'Default', profile_revision: 1,
        settings: { provider_options: { [provider]: {} }, request_timeout_seconds: 31, sleep_idle_seconds: -1 }, system_prompt: '' });
    }
    expect(next.entries.some(entry => entry.provider === provider)).toBe(false);
    expect(next.applied.anonymous).toBe(library.applied.anonymous);
    expect(defined(defined(next.applied['session:missing-first']).settings.provider_options)[provider])
      .not.toBe(defined(defined(next.applied['session:missing-second']).settings.provider_options)[provider]);
    expect(library).toEqual(before);
  });

  it('retains migration failure priority before default and missing-profile deletion errors', () => {
    const { library, discarded, fallback } = deletionFixture('llama.cpp');
    expect(() => deleteSettingsProfile(library, fallback.id)).toThrow('The default profile cannot be deleted. Choose another default profile first.');
    expect(() => deleteSettingsProfile(library, 'missing')).toThrow('This profile is no longer available.');
    const application = { ...defined(library.applied['session:first']), model: '/synthetic/Case.gguf' };
    const conflicting = { ...library, applied: { 'model:/synthetic/case.gguf': application,
      'model:/synthetic/Case.gguf': { ...application, system_prompt: 'Conflicting prompt' } } };
    const before = structuredClone(conflicting);
    for (const id of [fallback.id, discarded.id, 'missing']) {
      expect(() => deleteSettingsProfile(conflicting, id)).toThrow('Conflicting saved settings for the same model path.');
    }
    expect(conflicting).toEqual(before);
  });

  it('promotes a model profile in place when designated as default and detaches it from its source', () => {
    const source = { ...defaultSettingsProfile(), name: 'Chosen' };
    const copy = { ...captureProfile({ ...testConfig, ngl: 17, temperature: 0.2 }, 'Chosen', 'model', 'Chosen prompt'),
      source_id: source.id, source_scope: 'global' as const };
    const library = { ...emptyProfileLibrary(), entries: [source, copy], revision: 8 };
    const selected = setDefaultSettingsProfile(library, copy.id);
    const promoted = defaultSettingsProfileEntry(selected);
    expect(promoted).toMatchObject({ id: copy.id, name: copy.name, scope: 'global', legacy: true, coverage: [...MODEL_PROFILE_KEYS],
      settings: copy.settings, system_prompt: copy.system_prompt, revision: copy.revision + 1 });
    expect(promoted).not.toHaveProperty('model_key');
    expect(promoted).not.toHaveProperty('source_id');
    expect(promoted).not.toHaveProperty('source_scope');
    expect(selected.revision).toBe(8);
    expect(selected.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp').map(entry => entry.name)).toEqual(['Chosen', 'Chosen']);
    expect(applySettingsProfile({ ...testConfig, active_model: 'another.gguf' }, promoted)).toMatchObject({ ngl: 17, temperature: 0.2 });
    expect(deleteSettingsProfile(selected, source.id).entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')).toEqual([promoted]);
    expect(library.entries.filter(profile => (profile.provider ?? 'llama.cpp') === 'llama.cpp')[1]).toEqual(copy);
  });

  it('repairs missing default designations deterministically and preserves partial model coverage on promotion', () => {
    const model = { ...captureProfile(testConfig, 'Partial', 'model', ''), scope: 'model' as const, model_key: profileTargetKey(testConfig.active_model), legacy: true, coverage: ['temperature'], settings: { temperature: 0.3 } };
    const portable = captureProfile(testConfig, 'Portable', 'global', '');
    expect(defaultSettingsProfileEntry({ ...emptyProfileLibrary(), entries: [model, portable], default_profile_id: portable.id })).toEqual(portable);
    const onlyModel = ensureProfileLibrary({ ...emptyProfileLibrary(), entries: [model], default_profile_id: 'missing' });
    expect(defaultSettingsProfileEntry(onlyModel)).toMatchObject({ id: model.id, scope: 'global', coverage: ['temperature'], settings: model.settings });
    expect(ensureProfileLibrary(onlyModel)).toBe(onlyModel);
  });

  it('captures shared settings with an independent identity and preserves the prompt exactly', () => {
    const cfg = { ...structuredClone(testConfig), chat_options: { stop: [' end ', '\n\n'] } };
    const profile = captureProfile(cfg, '  Writing  ', 'model', '  Keep line breaks.\n');
    expect(profile).toMatchObject({ name: 'Writing', scope: 'global', revision: 1, system_prompt: '  Keep line breaks.\n' });
    expect(profile).not.toHaveProperty('model_key');
    expect(profile.settings).not.toHaveProperty('active_model');
    expect(profile.settings).not.toHaveProperty('port');
    expect(profile.settings).not.toHaveProperty('models_dir');
    expect(profileMatches(profile, cfg, 'Keep line breaks.')).toBe(true);
    cfg.chat_options.stop.push('changed');
    expect(profile.settings.chat_options?.stop).toEqual([' end ', '\n\n']);
    expect(profileMatches(profile, cfg, 'Keep line breaks.')).toBe(false);
    expect(captureProfile(testConfig, 'Writing', 'model', '').id).not.toBe(profile.id);
  });

  it('preserves the selected runtime when applying named and default profiles', () => {
    const pinned = captureProfile({ ...testConfig, active_backend: 'cuda', active_build: 'b6215' }, 'Pinned', 'global', '');
    const elsewhere = { ...testConfig, active_backend: 'vulkan', active_build: 'b11035' };

    expect(applySettingsProfile(elsewhere, pinned)).toMatchObject({ active_backend: elsewhere.active_backend, active_build: elsewhere.active_build });

    const unset = defaultSettingsProfile();
    expect(applySettingsProfile(elsewhere, unset)).toMatchObject({ active_backend: elsewhere.active_backend, active_build: elsewhere.active_build });
  });

  it('shares all engine options across models while preserving model and runtime identity', () => {
    const source = { ...testConfig, threads: 6, ctx_size: 8192, ngl: 99, spec_type: 'draft', spec_draft_model: 'draft.gguf',
      mmproj: 'vision.gguf', runtime_defaults: ['temperature', 'ngl', 'spec_draft_n_max'],
      server_args: ['--seed', '7'], gpu: { gpu_ids: ['runtime:vulkan:Vulkan0'], split_mode: 'none' as const, tensor_split: [] },
      lora_adapters: [{ path: 'adapter.gguf', scale: 0.5, enabled: true }],
    };
    const profile = captureProfile(source, 'Portable', 'global', 'Write clearly.');
    for (const field of ['gpu', 'ngl', 'n_cpu_moe', 'spec_type', 'spec_draft_n_max', 'spec_draft_model', 'mmproj', 'lora_adapters', 'server_args']) {
      expect(profile.settings).toHaveProperty(field);
    }
    expect(profile.settings).not.toHaveProperty('active_backend');
    expect(profile.settings).not.toHaveProperty('active_build');
    expect(profile.settings.runtime_defaults).toEqual(['ngl', 'spec_draft_n_max', 'temperature']);
    const target = { ...testConfig, active_model: 'second.gguf', mmproj: 'second-projector.gguf', runtime_defaults: ['ngl', 'ctx_size'] };
    const applied = applySettingsProfile(target, profile);
    expect(applied).toMatchObject({ active_model: target.active_model, active_backend: target.active_backend, active_build: target.active_build,
      ngl: source.ngl, mmproj: source.mmproj, threads: 6, ctx_size: 8192, server_args: source.server_args });
    expect(applied.runtime_defaults).toEqual(['ngl', 'spec_draft_n_max', 'temperature']);
    expect(profileMatches(profile, applied, 'Write clearly.')).toBe(true);
  });

  it('allows reuse and creation without a model while rejecting blank names', () => {
    const profile = captureProfile(testConfig, 'Model', 'model', '');
    expect(applySettingsProfile({ ...testConfig, active_model: 'another.gguf' }, profile).active_model).toBe('another.gguf');
    expect(profileMatches(profile, { ...testConfig, active_model: 'another.gguf' }, '')).toBe(true);
    expect(() => captureProfile(testConfig, ' ', 'global', '')).toThrow('name');
    expect(captureProfile({ ...testConfig, active_model: '' }, 'Named', 'model', '')).toMatchObject({ name: 'Named', scope: 'global' });
  });

  it('resets missing owned fields to defaults while legacy coverage only changes saved fields', () => {
    const partial: SettingsProfile = { id: 'partial', name: 'Partial', scope: 'global', revision: 1, settings: { temperature: 0.25 } };
    const target = { ...testConfig, ctx_size: 32000, top_k: 9, server_args: ['--seed', '5'], runtime_defaults: ['temperature', 'ngl'] };
    const replaced = applySettingsProfile(target, partial);
    expect(replaced.temperature).toBe(0.25);
    expect(replaced.runtime_defaults).toContain('top_k');
    expect(replaced.runtime_defaults).toContain('ctx_size');
    expect(replaced.runtime_defaults).not.toContain('temperature');
    expect(replaced.server_args).toEqual(['--seed', '5']);
    const legacy = applySettingsProfile(target, { ...partial, legacy: true, coverage: ['temperature'] });
    expect(legacy).toMatchObject({ temperature: 0.25, top_k: 9, ctx_size: 32000 });
    expect(legacy.runtime_defaults).toEqual(['ngl']);
    expect(profileMatches({ ...partial, legacy: true, coverage: ['temperature'] }, legacy, 'Unowned prompt')).toBe(true);
  });

  it('compares default markers, aliases, stop forms and object order without reordering meaningful arrays', () => {
    expect(settingsEqual(
      { temperature: 0.1, runtime_defaults: ['temperature', 'top_k', 'temperature'], chat_options: { stop: 'end', mirostat_lr: 0.3, seed: 5 } },
      { temperature: 1.5, runtime_defaults: ['top_k', 'temperature'], chat_options: { seed: 5, mirostat_eta: 0.3, stop: ['end'] } },
    )).toBe(true);
    expect(settingsEqual({ chat_options: { stop: [] } }, {})).toBe(true);
    expect(settingsEqual({ temperature: 0.8, runtime_defaults: ['temperature'] }, { temperature: 0.8 })).toBe(false);
    expect(settingsEqual({ chat_options: { stop: ['a', 'b'] } }, { chat_options: { stop: ['b', 'a'] } })).toBe(false);
    expect(settingsEqual({ server_args: ['--seed', '1'] }, { server_args: ['--seed', '2'] })).toBe(false);
  });

  it('keeps execution comparisons literal while saved snapshots exclude credentials and managed raw options', () => {
    const cfg = { ...testConfig, server_args: ['--api-key=synthetic-secret', '--host', '127.0.0.1', '--password', 'synthetic-password',
      '--lora-scaled', 'adapter.gguf', '0.5', '--seed', '-1', '--no-webui', '--custom-option=value'], api_key: 'synthetic-key' };
    expect(settingsSnapshot(cfg).server_args).toEqual(cfg.server_args);
    const profile = captureProfile(cfg, 'Safe snapshot', 'model', 'Prompt');
    const application = materializeProfileApplication(cfg, 'Prompt', profile);
    expect(application.settings.server_args).toEqual(['--seed', '-1', '--no-webui', '--custom-option=value']);
    expect(profile.settings.server_args).toEqual(application.settings.server_args);
    expect(application).toMatchObject({ model: cfg.active_model, profile_id: profile.id, profile_name: profile.name, profile_revision: 1, system_prompt: 'Prompt' });
    expect(application.settings).not.toHaveProperty('api_key');
    expect(cfg.server_args).toContain('--api-key=synthetic-secret');
    profile.settings.temperature = 0.1;
    expect(application.settings.temperature).toBe(testConfig.temperature);
  });
});

describe('settings a save would rewrite', () => {
  it('names each changed setting with the value it comes from and goes to', () => {
    const changes = changedSettings({ ctx_size: 4096, temperature: 0.8 }, { ctx_size: 8192, temperature: 0.8 });
    expect(changes).toEqual([{ key: 'ctx_size', before: 4096, after: 8192 }]);
  });

  it('lists changed nested options separately without repeating unchanged siblings', () => {
    const gpu = { gpu_ids: ['gpu-a'], main_gpu: 'gpu-a', split_mode: 'single' as const, tensor_split: [], draft_gpu_id: null };
    const changes = changedSettings(
      { chat_options: { min_p: 0.1, seed: 7 }, gpu },
      { chat_options: { min_p: 0.2, seed: 7, max_tokens: 128 }, gpu: { ...gpu, split_mode: 'layer' } },
    );
    expect(changes).toEqual([
      { key: 'chat_options.max_tokens', path: ['chat_options', 'max_tokens'], before: undefined, after: 128 },
      { key: 'chat_options.min_p', path: ['chat_options', 'min_p'], before: 0.1, after: 0.2 },
      { key: 'gpu.split_mode', path: ['gpu', 'split_mode'], before: 'single', after: 'layer' },
    ]);
  });

  it('keeps both values when a nested option changes from an object to a scalar', () => {
    expect(changedSettings(
      { chat_options: { response_format: { type: 'json_object' } } },
      { chat_options: { response_format: 'text' } },
    )).toEqual([{ key: 'chat_options.response_format', path: ['chat_options', 'response_format'],
      before: { type: 'json_object' }, after: 'text' }]);
  });

  it('shows changed runtime flags separately while keeping each flag with its values', () => {
    expect(changedSettings(
      { server_args: ['--cache-ram', '1', '--jinja'] },
      { server_args: ['--cache-ram', '2', '--mmap'] },
    )).toEqual([
      { key: 'server_args.--cache-ram', path: ['server_args', '--cache-ram'], before: ['--cache-ram 1'], after: ['--cache-ram 2'] },
      { key: 'server_args.--jinja', path: ['server_args', '--jinja'], before: ['--jinja'], after: undefined },
      { key: 'server_args.--mmap', path: ['server_args', '--mmap'], before: undefined, after: ['--mmap'] },
    ]);
  });

  it.each([
    { name: 'opposing flags', before: ['--mmap', '--no-mmap'], after: ['--no-mmap', '--mmap'] },
    { name: 'repeated flags', before: ['--mmap', '--no-mmap', '--mmap'], after: ['--mmap', '--mmap', '--no-mmap'] },
  ])('shows the full argument order alongside a value edit when $name move', ({ before, after }) => {
    const saved = { server_args: [...before, '--cache-ram', '1'] };
    const current = { server_args: [...after, '--cache-ram', '2'] };
    expect(changedSettings(saved, current)).toEqual([
      { key: 'server_args.--cache-ram', path: ['server_args', '--cache-ram'], before: ['--cache-ram 1'], after: ['--cache-ram 2'] },
      { key: 'server_args', before: saved.server_args, after: current.server_args },
    ]);
  });

  it('shows the full argument order when opposing flags only move', () => {
    const saved = { server_args: ['--mmap', '--no-mmap', '--cache-ram', '1'] };
    const current = { server_args: ['--no-mmap', '--mmap', '--cache-ram', '1'] };
    expect(changedSettings(saved, current)).toEqual([
      { key: 'server_args', before: saved.server_args, after: current.server_args },
    ]);
  });

  it('keeps value-only argument edits granular without a redundant full-argument row', () => {
    expect(changedSettings(
      { server_args: ['--mmap', '--no-mmap', '--cache-ram', '-1'] },
      { server_args: ['--mmap', '--no-mmap', '--cache-ram', '2'] },
    )).toEqual([
      { key: 'server_args.--cache-ram', path: ['server_args', '--cache-ram'], before: ['--cache-ram -1'], after: ['--cache-ram 2'] },
    ]);
  });

  it('names the adapter and field when one LoRA option changes', () => {
    expect(changedSettings(
      { lora_adapters: [{ path: 'models/adapter.gguf', enabled: true, scale: 0.5 }] },
      { lora_adapters: [{ path: 'models/adapter.gguf', enabled: true, scale: 0.75 }] },
    )).toEqual([{ key: 'lora_adapters.models/adapter.gguf.scale',
      path: ['lora_adapters', 'models/adapter.gguf', 'scale'], before: 0.5, after: 0.75 }]);
  });

  it('reports nothing exactly when the save would be a no-op', () => {
    // The list and the "unchanged" verdict come from the same comparison, so a
    // save cannot claim changes it would not make, or hide ones it would.
    const left = { ctx_size: 4096, runtime_defaults: ['threads', 'parallel'] };
    const right = { ctx_size: 4096, runtime_defaults: ['parallel', 'threads'] };
    expect(settingsEqual(left, right)).toBe(true);
    expect(changedSettings(left, right)).toEqual([]);
  });

  it('shows a setting handed back to the runtime as losing its value', () => {
    const changes = changedSettings({ threads: 12 }, { threads: 12, runtime_defaults: ['threads'] });
    expect(changes).toEqual([{ key: 'threads', before: 12, after: undefined, afterInherited: true }]);
  });

  it('shows each inherited option once, including a default without a saved override', () => {
    const changes = changedSettings(
      { threads: 12, top_k: 40, runtime_defaults: ['top_k'] },
      { threads: 12, top_k: 40, runtime_defaults: ['threads'] },
    );
    expect(changes).toEqual([
      { key: 'threads', before: 12, after: undefined, afterInherited: true },
      { key: 'top_k', before: undefined, after: 40, beforeInherited: true },
    ]);
  });

  it('names a default transition even when neither snapshot stores an override', () => {
    expect(changedSettings({ runtime_defaults: ['threads'] }, {}))
      .toEqual([{ key: 'threads', before: undefined, after: undefined, beforeInherited: true }]);
  });

  it('lists an added setting and a removed one alike', () => {
    const changes = changedSettings({ top_k: 40 }, { top_p: 0.9 });
    expect(changes.map(change => change.key).sort()).toEqual(['top_k', 'top_p']);
  });
  it('treats runtime-omitted sentinels as equal to inherited runtime defaults without masking non-sentinel overrides', () => {
    const sentinels = {
      spec_type: 'none',
      threads: 0,
      parallel: 0,
      n_cpu_moe: 0,
      reasoning: 'auto',
      reasoning_format: 'auto',
      reasoning_preserve: 'auto',
      reasoning_effort: 'default',
      reasoning_budget: -1,
      reasoning_budget_message: '',
      spec_draft_ngl: 'auto',
    };
    const inherited = {
      runtime_defaults: [
        'spec_type', 'threads', 'parallel', 'n_cpu_moe',
        'reasoning', 'reasoning_format', 'reasoning_preserve', 'reasoning_effort',
        'reasoning_budget', 'reasoning_budget_message', 'spec_draft_ngl',
      ],
    };
    expect(settingsEqual(sentinels, inherited)).toBe(true);
    expect(changedSettings(sentinels, inherited)).toEqual([]);

    expect(settingsEqual({ spec_type: 'draft-simple' }, { runtime_defaults: ['spec_type'] })).toBe(false);
    expect(changedSettings({ spec_type: 'draft-simple' }, { runtime_defaults: ['spec_type'] })).toEqual([
      { key: 'spec_type', before: 'draft-simple', after: undefined, afterInherited: true },
    ]);
    expect(settingsEqual({ threads: 12 }, { runtime_defaults: ['threads'] })).toBe(false);
    expect(settingsEqual({ temperature: 0.8 }, { runtime_defaults: ['temperature'] })).toBe(false);
  });

  it('creates an external engine default without rewriting built-in profiles or source data', () => {
    const source = ensureProfileLibrary(emptyProfileLibrary());
    const before = structuredClone(source);
    const expanded = ensureProfileLibrary(source, 'custom.personal');
    expect(expanded.entries.filter(entry => entry.provider !== 'custom.personal')).toEqual(source.entries);
    expect(defaultSettingsProfileEntry(expanded, 'custom.personal')).toMatchObject({ provider: 'custom.personal', settings: { provider_options: { 'custom.personal': {} } } });
    expect(ensureProfileLibrary(expanded, 'custom.personal')).toBe(expanded);
    expect(source).toEqual(before);
  });
});

describe('settings object key ordering', () => {
  const composed = '\u00e9';
  const decomposed = 'e\u0301';
  const left = { chat_options: { [composed]: 'composed-key value', [decomposed]: 'decomposed-key value' } };
  const right = { chat_options: { [decomposed]: 'decomposed-key value', [composed]: 'composed-key value' } };

  it('ignores insertion order for distinct literal keys with equal collation rank', () => {
    expect(composed).not.toBe(decomposed);
    expect(changedSettings(left, right)).toEqual([]);
    expect(settingsEqual(left, right)).toBe(true);
  });

  it('preserves changed literal keys and values while retaining meaningful array order', () => {
    const changed = { chat_options: { [decomposed]: 'changed literal value', [composed]: 'composed-key value' } };
    expect(settingsEqual(left, changed)).toBe(false);
    expect(changedSettings(left, changed)).toEqual([{ key: `chat_options.${decomposed}`, path: ['chat_options', decomposed],
      before: 'decomposed-key value', after: 'changed literal value' }]);
    expect(settingsEqual({ chat_options: { [composed]: 1 } }, { chat_options: { [decomposed]: 1 } })).toBe(false);
    expect(settingsEqual({ chat_options: { stop: ['a', 'b'] } }, { chat_options: { stop: ['b', 'a'] } })).toBe(false);
  });
});
