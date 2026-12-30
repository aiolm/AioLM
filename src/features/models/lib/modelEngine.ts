import * as api from '@/shared/api/index';
import { modelLoadable, modelSelectable, providerOf, registeredProviderIds, type ProviderId } from '@/shared/api/providers';
import type { AppConfig, GgufModel } from '@/shared/api/types';
import { savedExecution } from '@/shared/state/modelExecutionState';

/**
 * The engine to preselect when a model is opened: the current one if it can
 * take the model, otherwise one that has run this model before, otherwise one
 * with a usable runtime. The settings window still opens on its engine step, so
 * this is a starting point rather than a decision made for the user. Answers
 * at once unless several engines qualify and their runtimes must be looked up.
 */
export function engineForModel(cfg: AppConfig, model: GgufModel): ProviderId | Promise<ProviderId> {
  const current = providerOf(cfg);
  if (modelSelectable(model, current)) return current;
  const loadable = registeredProviderIds().filter(candidate => modelLoadable(model, candidate));
  if (loadable.length < 2) return loadable[0] ?? current;
  return preferredEngine(cfg, model, loadable);
}

async function preferredEngine(cfg: AppConfig, model: GgufModel, loadable: ProviderId[]): Promise<ProviderId> {
  const runtimes = await api.providerRuntimes().catch((): api.RuntimeInstance[] => []);
  const installed = loadable.filter(candidate => runtimes.some(runtime => runtime.provider === candidate && runtime.available));
  const usable = installed.length > 0 ? installed : loadable;
  return usable.find(candidate => savedExecution({ ...cfg, active_provider: candidate }, model.path)) ?? usable[0]!;
}
