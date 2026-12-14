import type * as api from '../api/index';
import { isProviderId } from '../api/providers';
import { executionConfig, executionSettings, type ExecutionSettings } from '../config/executionSettings';
import type { ProfileApplication } from '../config/profiles/settingsProfiles';
import type { ModelSettingsRequest } from './modelSettingsContext';

/**
 * The one model launch the app remembers: the execution settings and profile
 * of the latest launch from model settings that reached a ready model. Load
 * model reopens it at its options and the header Start runs it again, apart
 * from the startup model setup saved in the configuration.
 */
export const LAST_MODEL_LAUNCH_KEY = 'aiolm.last-model-launch.v1';

export interface LastModelLaunch {
  settings: ExecutionSettings;
  application: ProfileApplication;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A stored profile application, or nothing when its required fields are missing. */
export function sanitizeProfileApplication(raw: unknown): ProfileApplication | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.model !== 'string' || !isRecord(raw.settings) || typeof raw.system_prompt !== 'string') {
    return undefined;
  }
  const application: ProfileApplication = {
    model: raw.model,
    settings: structuredClone(raw.settings),
    system_prompt: raw.system_prompt,
  };
  if (isProviderId(raw.provider)) application.provider = raw.provider;
  if (typeof raw.profile_id === 'string') application.profile_id = raw.profile_id;
  if (typeof raw.profile_name === 'string') application.profile_name = raw.profile_name;
  if (
    typeof raw.profile_revision === 'number'
    && Number.isSafeInteger(raw.profile_revision)
    && raw.profile_revision > 0
  ) {
    application.profile_revision = raw.profile_revision;
  }
  return application;
}

function sanitizeSettings(raw: unknown): ExecutionSettings | undefined {
  if (!isRecord(raw) || typeof raw.active_model !== 'string' || !raw.active_model.trim()) return undefined;
  if (raw.active_provider !== undefined && !isProviderId(raw.active_provider)) return undefined;
  return executionSettings(raw);
}

export function readLastModelLaunch(): LastModelLaunch | null {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(LAST_MODEL_LAUNCH_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.launch)) return null;
    const settings = sanitizeSettings(parsed.launch.settings);
    const application = sanitizeProfileApplication(parsed.launch.application);
    return settings && application ? { settings, application } : null;
  } catch {
    return null;
  }
}

export function saveLastModelLaunch(config: api.AppConfig, application: ProfileApplication): void {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined' || !config.active_model.trim()) return;
  const launch: LastModelLaunch = { settings: executionSettings(config), application: structuredClone(application) };
  try {
    localStorage.setItem(LAST_MODEL_LAUNCH_KEY, JSON.stringify({ version: 1, launch }));
  } catch {
    // Storage may be unavailable in restricted browser contexts.
  }
}

/**
 * The editor request that reopens the remembered launch in the default slot
 * at its options. Like the model picker, its launch leaves the startup model
 * setup alone.
 */
export function lastModelLaunchRequest(cfg: api.AppConfig, launch: LastModelLaunch | null = readLastModelLaunch()): ModelSettingsRequest | null {
  if (!launch) return null;
  return {
    target: { kind: 'default' }, section: 'tuning', freshSelection: true,
    config: executionConfig(cfg, launch.settings), application: structuredClone(launch.application),
  };
}
