import { useRef, useState } from 'react';
import * as api from '../../../shared/api';
import { useI18n } from '../../../shared/i18n/i18n';
import { managedInstallCopy } from '../../../shared/i18n/managedInstallCopy';
import FeedbackBanner from '../../../shared/ui/FeedbackBanner';
import { LocalTaskCancelButton } from '../../../shared/ui/TaskCancellation';
import { finishTask, registerTask, updateTask, useTasks } from '../../../shared/state/taskRegistry';
import { notifyRuntimeInventoryChanged } from '../../../shared/runtime/runtimeInventoryEvents';
import { buildPhaseLabelKey } from '../../../shared/runtime/runtimeUtils';
import { errorMessage } from '../../../shared/api/errors';
import { isIpcErrorKind } from '../../../shared/api/ipcError';
import { activeProviderOperation, managedInstallTaskId } from './providerOperations';

/**
 * Installs an engine AioLM manages (MLX, vLLM) where it is chosen, with no
 * interpreter to pick: the backend provides its own Python. On success the
 * runtime inventory refreshes, so a runtime list selects the new runtime.
 */
export default function ManagedRuntimeInstall({ provider, name, version, disabled = false, hasInstallation }: {
  provider: api.ProviderId; name: string; version?: string; disabled?: boolean; hasInstallation: boolean;
}) {
  const { locale, t } = useI18n();
  const copy = managedInstallCopy[locale];
  const translate = useRef(t);
  translate.current = t;
  const [cancelError, setCancelError] = useState('');
  const taskId = managedInstallTaskId(provider);
  const tasks = useTasks();
  const active = activeProviderOperation(tasks);
  const task = tasks.find(entry => entry.id === taskId);
  const busy = active?.id === taskId;
  const progress = busy ? [task?.phase, task?.detail].filter(Boolean).join(': ')
    : task?.state === 'completed' ? copy.done(name) : '';
  const error = cancelError || (task?.state === 'failed' ? task.detail : undefined);

  const install = async () => {
    if (disabled || activeProviderOperation()) return;
    setCancelError('');
    let settled = false;
    let cancelRequested = false;
    const cancel = async () => {
      if (settled || cancelRequested) return;
      cancelRequested = true;
      updateTask(taskId, { state: 'cancelling' });
      try { await api.rtCancel(); }
      catch (cause) {
        if (settled) return;
        cancelRequested = false;
        updateTask(taskId, { state: 'running' });
        throw cause;
      }
    };
    registerTask({ id: taskId, kind: 'runtime', label: copy.installing(name), interruptible: true, cancel,
      downloadKind: 'runtime', notifyOnComplete: 'download' });
    // The progress subscription belongs to the install, even if this view closes.
    const progressSubscription = api.isNativeRuntimeAvailable() ? api.onProviderInstallProgress(event => {
      if (settled || event.provider !== provider) return;
      const phase = translate.current(`ui.${buildPhaseLabelKey(event.phase)}`);
      updateTask(taskId, { phase, detail: event.line });
    }).catch(() => undefined) : undefined;
    try {
      await api.providerInstall(provider);
      notifyRuntimeInventoryChanged();
      finishTask(taskId, 'completed');
    } catch (cause) {
      const cancelled = isIpcErrorKind(cause, 'cancelled');
      finishTask(taskId, cancelled ? 'cancelled' : 'failed', errorMessage(cause));
    } finally {
      settled = true;
      void progressSubscription?.then(stop => stop?.()).catch(() => undefined);
    }
  };

  const requestCancel = async () => {
    setCancelError('');
    try { await active?.cancel?.(); }
    catch (cause) { setCancelError(errorMessage(cause)); }
  };

  return <div className="managed-runtime-install">
    {!hasInstallation && <p>{copy.needed(name)}</p>}
    <p className="app-section-hint">{copy.automatic}</p>
    <div className="app-page-actions">
      <button type="button" className="app-button app-button--primary" disabled={disabled || !!active} onClick={() => void install()}>
        {busy ? copy.installing(name) : copy.install(name, version)}
      </button>
      {busy && <LocalTaskCancelButton taskId={taskId} onClick={() => void requestCancel()} className="app-button app-button--secondary">{t('common.cancel')}</LocalTaskCancelButton>}
    </div>
    {progress && <p role="status" className="managed-runtime-install__progress">{progress}</p>}
    {error && <FeedbackBanner tone="error">{error}</FeedbackBanner>}
  </div>;
}
