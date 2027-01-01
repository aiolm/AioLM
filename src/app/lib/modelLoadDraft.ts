import { assignedTarget } from "@/features/model-settings/lib/modelSettingsPersistence";
import { modelSelectable, providerOf, type ProviderId, type RuntimeInstance } from "@/shared/api/providers";
import type { AppConfig, GgufModel } from "@/shared/api/types";
import { profileLibrary } from "@/shared/config/profiles/profileEditor";
import { applyProfile } from "@/shared/config/profiles/profileWorkspaceState";
import { materializeProfileApplication, type ProfileApplication, type SettingsProfile } from "@/shared/config/profiles/settingsProfiles";
import { lastModelLaunchRequest } from "@/shared/state/lastModelLaunch";
import { previewExecution } from "@/shared/state/modelExecutionState";

/** What the monitor's form would load: a launch the settings window could show as it is. */
export interface ModelLoadDraft { config: AppConfig; application: ProfileApplication }

/** Runtimes that can take the model; any engine's while none is chosen. */
export function loadableRuntimes(runtimes: readonly RuntimeInstance[], model: GgufModel | undefined): RuntimeInstance[] {
  return runtimes.filter(runtime => runtime.available && (!model || modelSelectable(model, runtime.provider)));
}

export const isLoadableModel = (model: GgufModel, providers: readonly ProviderId[]): boolean =>
  !model.is_vision && !model.shards?.missing.length && providers.some(provider => modelSelectable(model, provider));

export function usesRuntime(cfg: AppConfig, runtime: RuntimeInstance): boolean {
  if (runtime.provider !== providerOf(cfg)) return false;
  return runtime.provider === "llama.cpp"
    ? runtime.backend === cfg.active_backend && runtime.build === cfg.active_build
    : runtime.id === cfg.active_runtime;
}

const selection = (runtime: RuntimeInstance): Partial<AppConfig> => runtime.provider === "llama.cpp"
  ? { active_provider: runtime.provider, active_runtime: "", active_backend: runtime.backend ?? "", active_build: runtime.build ?? "" }
  : { active_provider: runtime.provider, active_runtime: runtime.id };

/** The last launch as it ran, or the startup model; nothing when no model was ever chosen. */
export function initialLoadDraft(cfg: AppConfig): ModelLoadDraft | null {
  const last = lastModelLaunchRequest(cfg);
  if (last?.config && last.application) return { config: last.config, application: last.application };
  return cfg.active_model.trim() ? assignedTarget(structuredClone(cfg)) : null;
}

/** Another model keeps the runtime while its engine can take it, and otherwise gets one that can. */
export function draftWithModel(cfg: AppConfig, previous: AppConfig, model: GgufModel, engine: ProviderId, runtimes: readonly RuntimeInstance[]): ModelLoadDraft {
  const usable = runtimes.filter(runtime => runtime.available && runtime.provider === engine);
  const runtime = usable.find(item => usesRuntime(previous, item)) ?? usable.find(item => usesRuntime(cfg, item)) ?? usable[0];
  const selected: AppConfig = { ...cfg, active_provider: engine, active_runtime: "", ...(runtime ? selection(runtime) : {}) };
  // The settings a model ran with include its runtime, which may be gone since.
  return assignedTarget({ ...selected, ...previewExecution(selected, model.path), ...(runtime ? selection(runtime) : { active_provider: engine, active_runtime: "" }), active_model: model.path });
}

/** Options belong to the profile, so another build of the engine keeps them; another engine starts from its own. */
export function draftWithRuntime(draft: ModelLoadDraft, runtime: RuntimeInstance): ModelLoadDraft {
  const config = { ...draft.config, ...selection(runtime) };
  if (runtime.provider === providerOf(draft.config)) return { ...draft, config };
  return assignedTarget({ ...config, mmproj: "", spec_draft_model: "" });
}

export function draftWithProfile(draft: ModelLoadDraft, profile: SettingsProfile): ModelLoadDraft {
  const config = applyProfile(draft.config, profile);
  return { config, application: materializeProfileApplication(config, profile.system_prompt ?? "", profile) };
}

export function loadProfiles(cfg: AppConfig): SettingsProfile[] {
  return profileLibrary(cfg).entries.filter(entry => (entry.provider ?? "llama.cpp") === providerOf(cfg));
}
