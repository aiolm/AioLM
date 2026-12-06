import type * as api from '../../../shared/api/index';
import { isProviderId } from '../../../shared/api/providers';
import type { ProfileApplication, RUNTIME_SELECTION_KEYS } from '../../../shared/config/settingsProfiles';

export const BENCHMARK_TARGET_KEY = 'aiolm.benchmark-target.v1';

export type RuntimeSelection = Partial<Pick<api.AppConfig, typeof RUNTIME_SELECTION_KEYS[number]>>;

export interface BenchmarkTargetSelection {
  runtime?: RuntimeSelection;
  application?: ProfileApplication;
  temporary?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeRuntime(raw: unknown): RuntimeSelection | undefined {
  if (!isRecord(raw)) return undefined;
  const runtime: RuntimeSelection = {};
  if (isProviderId(raw.active_provider)) runtime.active_provider = raw.active_provider;
  if (typeof raw.active_runtime === 'string') runtime.active_runtime = raw.active_runtime;
  if (typeof raw.active_backend === 'string') runtime.active_backend = raw.active_backend;
  if (typeof raw.active_build === 'string') runtime.active_build = raw.active_build;
  return Object.keys(runtime).length > 0 ? runtime : undefined;
}

function sanitizeApplication(raw: unknown): ProfileApplication | undefined {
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

export function readBenchmarkTargetSelection(): BenchmarkTargetSelection | null {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(BENCHMARK_TARGET_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.selection)) return null;
    const selection = parsed.selection;
    const runtime = sanitizeRuntime(selection.runtime);
    const application = sanitizeApplication(selection.application);
    const hasModel = Boolean(application?.model.trim());
    const hasRuntime = Boolean(
      runtime?.active_runtime?.trim()
      || runtime?.active_backend?.trim()
      || runtime?.active_build?.trim(),
    );
    if (!hasModel && !hasRuntime) return null;
    return {
      ...(runtime ? { runtime } : {}),
      ...(application ? { application } : {}),
      temporary: Boolean(selection.temporary),
    };
  } catch {
    return null;
  }
}

export function saveBenchmarkTargetSelection(selection: BenchmarkTargetSelection | null): void {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return;
  try {
    if (selection === null) localStorage.removeItem(BENCHMARK_TARGET_KEY);
    else localStorage.setItem(BENCHMARK_TARGET_KEY, JSON.stringify({ version: 1, selection }));
  } catch {
    // Storage may be unavailable in restricted browser contexts.
  }
}
