import { registeredProviderIds, modelLoadable, modelSelectable, providerOf } from '@/shared/api/providers';
import { useEffect, useState } from 'react';
import * as api from '@/shared/api/index';
import type { AppStore } from '@/shared/state/store';
import type { ViewId } from '@/shared/types/navigation';
import type { GgufModel } from '@/shared/api/types';
import { normalizeDisplayText } from '@/shared/lib/displayPaths';
import { useSessionPolling } from '@/shared/hooks/useSessionPolling';
import FeedbackBanner from '@/shared/components/feedback/FeedbackBanner';
import PanelFeedback from '@/shared/components/feedback/PanelFeedback';
import { useModelSettings } from '@/shared/state/modelSettingsContext';
import { modelChoiceRequest, projectorChoiceRequest } from '@/shared/state/modelSettingsContext';
import { previewExecution } from '@/shared/state/modelExecutionState';
import ModelsPanel from './Models';
import LoadedModels, { type SessionPoll } from './components/LoadedModels';

export type ExecutionSection = 'setup' | 'tuning' | 'profiles' | 'lora' | 'gpu';
type Props = { store: AppStore; active: boolean; section: { id: ExecutionSection; revision: number }; onNavigate: (view: ViewId) => void; onSelectModel: (path: string) => Promise<void> };

export default function ModelWorkspace({ store, onSelectModel, onNavigate, active }: Props) {
  const settings = useModelSettings();
  const [error, setError] = useState('');
  // One detailed subscription serves the loaded-model controls and the
  // library's loaded markers; it pauses with the page like every other consumer.
  const [poll, setPoll] = useState<SessionPoll>({ sessions: [] });
  const [sessionsReady, setSessionsReady] = useState(false);
  useEffect(() => {
    if (!active) setSessionsReady(false);
  }, [active]);
  const refreshSessions = useSessionPolling({
    active: active && api.isNativeRuntimeAvailable(),
    details: true,
    onData: sessions => { setPoll({ sessions }); setSessionsReady(true); },
    onError: cause => { setPoll(current => ({ sessions: current.sessions, error: cause })); setSessionsReady(false); },
  });
  const select = async (model: GgufModel) => {
    if (!store.cfg || model.shards?.missing.length) return;
    try {
      if (settings) {
        // A supporting file never loads as the primary model; its row attaches
        // it to the default slot's model instead.
        if (model.is_vision) { settings.open(projectorChoiceRequest(store.cfg, model.path)); return; }
        const provider = providerOf(store.cfg);
        const selectable = modelSelectable(model, provider);
        const active_provider = selectable ? provider : registeredProviderIds().find(candidate => modelLoadable(model, candidate)) ?? provider;
        const selected = { ...store.cfg, active_provider };
        settings.open(modelChoiceRequest(store.cfg, store.status.state, { ...selected, ...previewExecution(selected, model.path), active_model: model.path,
          active_runtime: selectable ? store.cfg.active_runtime : '' }));
      }
      else await onSelectModel(model.path);
    } catch (cause) { setError(String(cause)); }
  };
  return <div className="model-workspace">
    {error && <PanelFeedback><FeedbackBanner tone="error" onDismiss={() => setError('')}>{normalizeDisplayText(error)}</FeedbackBanner></PanelFeedback>}
    <div className="model-workspace-library"><ModelsPanel store={store} onSelectModel={select} onDiscoverModels={() => onNavigate('discover')} compact active={active} sessions={poll.sessions} sessionsReady={sessionsReady}>
      <LoadedModels store={store} poll={poll} refresh={refreshSessions} onNavigate={onNavigate} />
    </ModelsPanel></div>
  </div>;
}
