import { providerOf } from '@/shared/api/providers';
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
import { engineForModel } from './lib/modelEngine';
import LoadedModels, { type SessionPoll } from './components/LoadedModels';

export type ExecutionSection = 'setup' | 'tuning' | 'profiles' | 'lora' | 'gpu';
type Props = { store: AppStore; active: boolean; section: { id: ExecutionSection; revision: number };
  /** Show the saved sessions in place of the library. */
  showSessions?: boolean; onNavigate: (view: ViewId) => void; onSelectModel: (path: string) => Promise<void>;
  /** Opens the settings of the session that has this model loaded; false when none has. */
  onOpenLoadedSettings?: (path: string) => boolean;
  /** How many models the library lists, for the navigation beside its pages. */
  onModelCount?: (count: number) => void };

export default function ModelWorkspace({ store, onSelectModel, onOpenLoadedSettings, onNavigate, onModelCount, active, showSessions = false }: Props) {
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
        if (onOpenLoadedSettings?.(model.path)) return;
        const cfg = store.cfg;
        const engine = engineForModel(cfg, model);
        const active_provider = typeof engine === 'string' ? engine : await engine;
        const selected = { ...cfg, active_provider };
        settings.open(modelChoiceRequest(cfg, store.status.state, { ...selected, ...previewExecution(selected, model.path), active_model: model.path,
          active_runtime: active_provider === providerOf(cfg) ? cfg.active_runtime : '' }));
      }
      else await onSelectModel(model.path);
    } catch (cause) { setError(String(cause)); }
  };
  return <div className="model-workspace">
    {error && <PanelFeedback><FeedbackBanner tone="error" onDismiss={() => setError('')}>{normalizeDisplayText(error)}</FeedbackBanner></PanelFeedback>}
    <div className="model-workspace-library" hidden={showSessions}>
      <ModelsPanel store={store} onSelectModel={select} onDiscoverModels={() => onNavigate('discover')} onModelCount={onModelCount} compact active={active} sessions={poll.sessions} sessionsReady={sessionsReady} />
    </div>
    <div className="model-workspace-library" hidden={!showSessions}>
      <LoadedModels store={store} poll={poll} refresh={refreshSessions} onNavigate={onNavigate} />
    </div>
  </div>;
}
