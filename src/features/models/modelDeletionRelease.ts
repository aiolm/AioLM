import type { AppConfig, ModelDeletionPlan, ReleasedSelection, SessionDefinition } from '../../shared/api/types';
import type { SettingsProfileLibrary } from '../../shared/config/settingsProfiles';
import { sessionConfig } from '../../shared/runtime/sessionUtils';

/**
 * Settings changes around deleting a model the saved configuration still
 * names. Every patch is computed from the configuration the save queue holds
 * when it runs, and changes a value only while it still holds what the
 * deletion plan reported, so a choice made in the meantime is kept.
 */

const SELECTION_KEYS = ['active_model', 'mmproj', 'spec_draft_model'] as const;
type SelectionKey = typeof SELECTION_KEYS[number];
type ReleasedKey = SelectionKey | 'spec_type';

/** Mirrors the backend: a speculative type inherited from the runtime defaults is not in use. */
export function speculativeEnabled(cfg: Pick<AppConfig, 'spec_type' | 'runtime_defaults'>): boolean {
  const type = cfg.spec_type?.trim() ?? '';
  return !(cfg.runtime_defaults ?? []).includes('spec_type') && type !== '' && type !== 'none';
}

export function hasSelection(plan: ModelDeletionPlan): boolean {
  return SELECTION_KEYS.some(key => plan[key] != null);
}

export function hasReferences(plan: ModelDeletionPlan): boolean {
  return plan.api_listed_models.length > 0 || plan.sessions.length > 0
    || plan.profile_applications.length > 0 || plan.profile_settings.length > 0 || plan.profile_entries.length > 0;
}

/** What the release wrote and what it replaced, so a refused deletion can put it back. */
export interface SelectionRelease {
  patch: Partial<Pick<AppConfig, ReleasedKey>>;
  previous: Partial<Pick<AppConfig, ReleasedKey>>;
}

/** Clear the saved model, projector and draft the deletion would remove, and stop speculative decoding without its draft. */
export function releaseSelection(current: AppConfig, plan: ModelDeletionPlan): SelectionRelease {
  const release: SelectionRelease = { patch: {}, previous: {} };
  for (const key of SELECTION_KEYS) {
    const saved = plan[key];
    if (saved != null && current[key] === saved) {
      release.patch[key] = '';
      release.previous[key] = saved;
    }
  }
  if (release.patch.spec_draft_model !== undefined && speculativeEnabled(current)) {
    release.patch.spec_type = 'none';
    release.previous.spec_type = current.spec_type;
  }
  return release;
}

/** Undo a release after a deletion that removed nothing, keeping any value chosen since. */
export function restoreSelection(current: AppConfig, release: SelectionRelease): Partial<AppConfig> {
  const patch: Partial<Pick<AppConfig, ReleasedKey>> = {};
  for (const key of Object.keys(release.previous) as ReleasedKey[]) {
    if (current[key] === release.patch[key]) patch[key] = release.previous[key];
  }
  return patch;
}

function cleanSession(current: AppConfig, definition: SessionDefinition, plan: ModelDeletionPlan): SessionDefinition {
  const binding = plan.sessions.find(entry => entry.id === definition.id);
  if (!binding) return definition;
  const models = { ...definition.models };
  let execution = definition.execution;
  let changed = false;
  if (binding.mmproj != null && models.mmproj === binding.mmproj) {
    models.mmproj = '';
    changed = true;
  }
  if (binding.draft_model != null && models.draft_model === binding.draft_model) {
    // The session may inherit its speculative type from the saved settings,
    // so judge what it would launch with, and turn it off for this session only.
    if (speculativeEnabled(sessionConfig(current, definition))) execution = { ...(execution ?? {}), spec_type: 'none' };
    models.draft_model = '';
    changed = true;
  }
  // A deleted primary model stays named: the session is the user's to repoint,
  // and the library marks it as missing until then.
  return changed ? { ...definition, models, ...(execution ? { execution } : {}) } : definition;
}

type ProfileSettings = SettingsProfileLibrary['applied'][string]['settings'];

/** Empty a projector or draft that still names the deleted model; null when nothing matched. */
function cleanSettings(settings: ProfileSettings, binding: { mmproj: string | null; spec_draft_model: string | null }): ProfileSettings | null {
  const next = { ...settings };
  let touched = false;
  if (binding.mmproj != null && next.mmproj === binding.mmproj) {
    next.mmproj = '';
    touched = true;
  }
  if (binding.spec_draft_model != null && next.spec_draft_model === binding.spec_draft_model) {
    if (next.spec_type !== undefined && speculativeEnabled({ spec_type: next.spec_type, runtime_defaults: next.runtime_defaults })) {
      next.spec_type = 'none';
    }
    next.spec_draft_model = '';
    touched = true;
  }
  return touched ? next : null;
}

function cleanProfiles(library: SettingsProfileLibrary, plan: ModelDeletionPlan): SettingsProfileLibrary | null {
  const applied = { ...library.applied };
  let changed = false;
  for (const { key, model } of plan.profile_applications) {
    if (applied[key]?.model === model) {
      delete applied[key];
      changed = true;
    }
  }
  for (const binding of plan.profile_settings) {
    const application = applied[binding.key];
    const settings = application && cleanSettings(application.settings, binding);
    if (application && settings) {
      applied[binding.key] = { ...application, settings };
      changed = true;
    }
  }
  // A reusable profile is edited like any other profile save: its own
  // revision moves with the library's.
  const entries = library.entries.map(entry => {
    const binding = plan.profile_entries.find(candidate => candidate.id === entry.id);
    const settings = binding && cleanSettings(entry.settings, binding);
    return settings ? { ...entry, settings, revision: entry.revision + 1 } : entry;
  });
  if (entries.some((entry, index) => entry !== library.entries[index])) changed = true;
  return changed ? { ...library, entries, applied, revision: library.revision + 1 } : null;
}

/**
 * After the deletion: drop what still names the deleted model. That includes
 * a model, projector or draft selected again while the deletion ran, which
 * now points at a file that is gone, as well as the API list, saved sessions
 * and applied settings. `deleted` holds the paths the request removed.
 */
export function referenceCleanup(current: AppConfig, plan: ModelDeletionPlan, deleted: readonly string[]): Partial<AppConfig> {
  const patch: Partial<AppConfig> = {};
  for (const key of SELECTION_KEYS) {
    const value = current[key];
    if (value && (deleted.includes(value) || value === plan[key])) patch[key] = '';
  }
  if (patch.spec_draft_model !== undefined && speculativeEnabled(current)) patch.spec_type = 'none';
  const listed = current.api_listed_models ?? [];
  const kept = listed.filter(value => !plan.api_listed_models.includes(value));
  if (kept.length !== listed.length) patch.api_listed_models = kept;
  const sessions = current.sessions ?? [];
  const cleaned = sessions.map(definition => cleanSession(current, definition, plan));
  if (cleaned.some((definition, index) => definition !== sessions[index])) patch.sessions = cleaned;
  const library = current.settings_profiles ? cleanProfiles(current.settings_profiles, plan) : null;
  if (library) patch.settings_profiles = library;
  return patch;
}

/** The release as the deletion record keeps it: each changed value with what it replaced. */
export function recordedRelease(release: SelectionRelease | undefined): ReleasedSelection {
  const recorded: ReleasedSelection = {};
  if (!release) return recorded;
  for (const key of Object.keys(release.previous) as ReleasedKey[]) {
    const written = release.patch[key];
    if (written !== undefined) recorded[key] = { previous: release.previous[key] ?? '', written };
  }
  return recorded;
}
