import { describe, expect, it } from 'vitest';
import type { AppConfig, ModelDeletionPlan, SessionDefinition } from '../../shared/api/types';
import type { SettingsProfile, SettingsProfileLibrary } from '../../shared/config/settingsProfiles';
import { testConfig } from '../../testing/appStore';
import { deletionPlanDivergesFromConfig, referenceCleanup, releaseSelection, restoreSelection, speculativeEnabled } from './modelDeletionRelease';

const deleted = '/models/draft.gguf';
const other = '/models/other.gguf';

function plan(overrides: Partial<ModelDeletionPlan> = {}): ModelDeletionPlan {
  return {
    active_model: null, mmproj: null, spec_draft_model: null,
    api_listed_models: [], sessions: [], profile_applications: [], profile_settings: [], profile_entries: [],
    ...overrides,
  };
}

function config(overrides: Partial<AppConfig> = {}): AppConfig {
  return { ...structuredClone(testConfig), models_dir: '/models', active_model: other, mmproj: '', spec_draft_model: deleted, spec_type: 'draft', runtime_defaults: [], ...overrides };
}

function session(id: string, models: Partial<SessionDefinition['models']>, execution?: SessionDefinition['execution']): SessionDefinition {
  return {
    id, name: id, enabled: true,
    models: { primary_model: other, mmproj: '', draft_model: '', ...models },
    gpu: { gpu_ids: [], split_mode: 'layer', tensor_split: [] },
    ...(execution ? { execution } : {}),
  };
}

describe('releasing the saved selection before a deletion', () => {
  it('clears the bound draft and turns off speculative decoding that needs it', () => {
    const current = config();
    const release = releaseSelection(current, plan({ spec_draft_model: deleted }));
    expect(release.patch).toEqual({ spec_draft_model: '', spec_type: 'none' });
    expect(release.previous).toEqual({ spec_draft_model: deleted, spec_type: 'draft' });
  });

  it('leaves an inherited speculative type and a value changed since the plan alone', () => {
    expect(speculativeEnabled({ spec_type: 'draft', runtime_defaults: ['spec_type'] })).toBe(false);
    expect(releaseSelection(config({ runtime_defaults: ['spec_type'] }), plan({ spec_draft_model: deleted })).patch).toEqual({ spec_draft_model: '' });
    expect(releaseSelection(config({ spec_draft_model: '/models/newer.gguf' }), plan({ spec_draft_model: deleted })).patch).toEqual({});
  });

  it('restores only values still holding what the release wrote', () => {
    const release = releaseSelection(config(), plan({ spec_draft_model: deleted }));
    const afterRelease = config({ spec_draft_model: '', spec_type: 'none' });
    expect(restoreSelection(afterRelease, release)).toEqual({ spec_draft_model: deleted, spec_type: 'draft' });
    const changedSince = config({ spec_draft_model: '/models/newer.gguf', spec_type: 'none' });
    expect(restoreSelection(changedSince, release)).toEqual({ spec_type: 'draft' });
  });
});

describe('cleaning references after a deletion', () => {
  it('clears a selection that names a deleted file again, and nothing else', () => {
    expect(referenceCleanup(config({ spec_draft_model: '' }), plan(), [deleted])).toEqual({});
    expect(referenceCleanup(config(), plan(), [deleted])).toEqual({ spec_draft_model: '', spec_type: 'none' });
  });

  it('drops the API listing and empties session companions, keeping a deleted primary model named', () => {
    const current = config({
      spec_draft_model: '', spec_type: 'none',
      api_listed_models: [deleted, other],
      sessions: [
        session('primary', { primary_model: deleted }),
        session('explicit', { draft_model: deleted }, { spec_type: 'draft' }),
        session('inherits', { draft_model: deleted }),
        session('changed', { draft_model: '/models/newer.gguf' }, { spec_type: 'draft' }),
      ],
    });
    const result = referenceCleanup(current, plan({
      api_listed_models: [deleted],
      sessions: [
        { id: 'primary', name: 'primary', primary_model: deleted, mmproj: null, draft_model: null },
        { id: 'explicit', name: 'explicit', primary_model: null, mmproj: null, draft_model: deleted },
        { id: 'inherits', name: 'inherits', primary_model: null, mmproj: null, draft_model: deleted },
        { id: 'changed', name: 'changed', primary_model: null, mmproj: null, draft_model: deleted },
      ],
    }), [deleted]);
    expect(result.api_listed_models).toEqual([other]);
    const [primary, explicit, inherits, changed] = result.sessions!;
    expect(primary).toBe(current.sessions![0]);
    expect(explicit!.models.draft_model).toBe('');
    expect(explicit!.execution).toEqual({ spec_type: 'none' });
    // The saved settings no longer speculate, so the inheriting session needs no override.
    expect(inherits!.models.draft_model).toBe('');
    expect(inherits!.execution).toBeUndefined();
    expect(changed).toBe(current.sessions![3]);
  });

  it('overrides an inherited speculative type for one session whose draft was removed', () => {
    const current = config({ spec_draft_model: other, sessions: [session('inherits', { draft_model: deleted })] });
    const result = referenceCleanup(current, plan({
      sessions: [{ id: 'inherits', name: 'inherits', primary_model: null, mmproj: null, draft_model: deleted }],
    }), [deleted]);
    expect(result.sessions![0]!.execution).toEqual({ spec_type: 'none' });
    expect(result.spec_type).toBeUndefined();
  });

  it('removes settings applied to the deleted model and its use as another model\'s draft in one new library revision', () => {
    const library: SettingsProfileLibrary = {
      version: 1, revision: 7, entries: [], legacy_imported: false,
      applied: {
        'model:deleted': { model: deleted, settings: {}, system_prompt: '' },
        'model:other': { model: other, settings: { spec_draft_model: deleted, spec_type: 'draft' }, system_prompt: '' },
        'model:inherits': { model: other, settings: { spec_draft_model: deleted, spec_type: 'draft', runtime_defaults: ['spec_type'] }, system_prompt: '' },
        'session:kept': { model: deleted, settings: {}, system_prompt: '' },
      },
    };
    const result = referenceCleanup(config({ spec_draft_model: '', settings_profiles: library }), plan({
      profile_applications: [{ key: 'model:deleted', model: deleted }],
      profile_settings: [
        { key: 'model:other', mmproj: null, spec_draft_model: deleted },
        { key: 'model:inherits', mmproj: null, spec_draft_model: deleted },
      ],
    }), [deleted]);
    const cleaned = result.settings_profiles!;
    expect(cleaned.revision).toBe(8);
    expect(Object.keys(cleaned.applied).sort()).toEqual(['model:inherits', 'model:other', 'session:kept']);
    expect(cleaned.applied['model:other']!.settings).toEqual({ spec_draft_model: '', spec_type: 'none' });
    expect(cleaned.applied['model:inherits']!.settings).toEqual({ spec_draft_model: '', spec_type: 'draft', runtime_defaults: ['spec_type'] });
    expect(library.revision).toBe(7);
  });

  it('stops reusable profiles from naming the deleted model, raising each edited profile\x27s revision', () => {
    const profile = (id: string, settings: SettingsProfile['settings']): SettingsProfile => ({ id, name: id, scope: 'global', provider: 'llama.cpp', revision: 3, settings });
    const library: SettingsProfileLibrary = {
      version: 1, revision: 5, legacy_imported: false, applied: {},
      entries: [
        profile('uses-draft', { spec_draft_model: deleted, spec_type: 'draft' }),
        profile('changed', { spec_draft_model: '/models/newer.gguf', spec_type: 'draft' }),
        profile('unrelated', { mmproj: other }),
      ],
    };
    const result = referenceCleanup(config({ spec_draft_model: '', settings_profiles: library }), plan({
      profile_entries: [
        { id: 'uses-draft', mmproj: null, spec_draft_model: deleted },
        { id: 'changed', mmproj: null, spec_draft_model: deleted },
      ],
    }), [deleted]);
    const cleaned = result.settings_profiles!;
    expect(cleaned.revision).toBe(6);
    expect(cleaned.entries[0]).toEqual({ ...library.entries[0], revision: 4, settings: { spec_draft_model: '', spec_type: 'none' } });
    expect(cleaned.entries[1]).toBe(library.entries[1]);
    expect(cleaned.entries[2]).toBe(library.entries[2]);
  });

  it('leaves the library untouched when an application changed since the plan', () => {
    const library: SettingsProfileLibrary = {
      version: 1, revision: 2, entries: [], legacy_imported: false,
      applied: { 'model:deleted': { model: '/models/renamed.gguf', settings: {}, system_prompt: '' } },
    };
    const result = referenceCleanup(config({ spec_draft_model: '', settings_profiles: library }), plan({
      profile_applications: [{ key: 'model:deleted', model: deleted }],
    }), [deleted]);
    expect(result.settings_profiles).toBeUndefined();
  });

  it('matches paths across separators/case and snapshot child prefixes, and detects CLI divergence', () => {
    const winDraft = String.raw`C:\Models\Draft.GGUF`;
    const winSnap = String.raw`C:\Models\hf\Org\Repo\snapshots\0123456789abcdef0123456789abcdef01234567`;
    const current = config({
      spec_draft_model: 'c:/models/draft.gguf',
      api_listed_models: [`${winSnap}/model.safetensors`, other],
    });
    const release = releaseSelection(current, plan({ spec_draft_model: winDraft }));
    expect(release.patch).toEqual({ spec_draft_model: '', spec_type: 'none' });
    expect(deletionPlanDivergesFromConfig(current, plan({ spec_draft_model: winDraft, api_listed_models: ['C:/models/hf/org/repo/snapshots/0123456789abcdef0123456789abcdef01234567/model.safetensors'] }))).toBe(false);
    expect(deletionPlanDivergesFromConfig(current, plan({ active_model: '/models/cli-selected.gguf' }))).toBe(true);

    const cleaned = referenceCleanup(current, plan(), [winDraft, `${winSnap}/`]);
    expect(cleaned.spec_draft_model).toBe('');
    expect(cleaned.spec_type).toBe('none');
    expect(cleaned.api_listed_models).toEqual([other]);
  });
});
