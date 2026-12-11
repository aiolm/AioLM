import { runtimeAdapterCopy } from '../../../shared/i18n/runtimeAdapterCopy';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import * as api from '../../../shared/api';
import { useI18n } from '../../../shared/i18n/i18n';
import { providerCopy } from '../../../shared/i18n/providerCopy';
import { managedInstallCopy } from '../../../shared/i18n/managedInstallCopy';
import FeedbackBanner from '../../../shared/ui/FeedbackBanner';
import { finishTask, registerTask, updateTask, useTasks } from '../../../shared/state/taskRegistry';
import { LocalTaskCancelButton } from '../../../shared/ui/TaskCancellation';
import Badge from '../../../shared/ui/Badge';
import { providerDisplayName, isExternalProvider } from '../../../shared/api/providers';
import { notifyRuntimeInventoryChanged, useRuntimeInventoryRevision } from '../../../shared/runtime/runtimeInventoryEvents';
import { buildPhaseLabelKey } from '../../../shared/runtime/runtimeUtils';
import { adapterCatalogCopy } from '../../../shared/i18n/adapterCatalogCopy';
import { runtimeInstanceLabel } from '../../../shared/i18n/runtimeInstanceText';
import { shouldConfirmDestructive } from '../../../shared/config/preferences';
import ConfirmDialog from '../../../shared/ui/ConfirmDialog';
import { providerRuntimeReferences } from '../runtimeReferences';
import { RuntimeRemovalTargets } from '../RuntimeRemovalNotice';
import { normalizeDisplayText } from '../../../shared/lib/displayPaths';
import { runtimeAutoCopy } from '../../../shared/i18n/runtimeAutoCopy';
import { errorMessage } from '../../../shared/api/errors';
import { isIpcErrorKind } from '../../../shared/api/ipcError';
import { activeProviderOperation, PROVIDER_ENVIRONMENT_TASK_ID as TASK_ID } from './providerOperations';

export default function ProviderEnvironments({ active, provider: selectedProvider, initialCatalog, initialRuntimes, revision: refreshRevision = 0, cfg, resourcesInUse = false, operationBusy = false, removalBlocked = operationBusy, onBusyChange, onRemoved }: { active: boolean; provider?: api.ProviderId; initialCatalog?: api.ProviderDescription[]; initialRuntimes?: api.RuntimeInstance[]; revision?: number; cfg?: api.AppConfig | null; resourcesInUse?: boolean; operationBusy?: boolean; /** Runtime work elsewhere that keeps runtimes from being removed; a download install does not. */ removalBlocked?: boolean; onBusyChange?: (busy: boolean) => void; onRemoved?: () => Promise<void> | void }) {
  const { locale, t } = useI18n(); const copy = providerCopy[locale]; const installCopy = managedInstallCopy[locale];
  const translate = useRef(t);
  translate.current = t;
  const [catalog, setCatalog] = useState<api.ProviderDescription[]>(() => initialCatalog ?? []);
  const [runtimes, setRuntimes] = useState<api.RuntimeInstance[]>(() => initialRuntimes ?? []);
  const [python, setPython] = useState(''); const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  const [result, setResult] = useState('');
  const [pendingRemoval, setPendingRemoval] = useState<api.RuntimeInstance | null>(null);
  const removalCopy = runtimeAdapterCopy[locale];
  const removalReferences = pendingRemoval ? providerRuntimeReferences(cfg, pendingRemoval.provider, pendingRemoval.id) : [];
  // A removal runs on its own, beside an install: the install writes a new
  // runtime under a fresh id, so it never touches one that is being removed.
  const [removing, setRemoving] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);
  const removalLock = useRef(false);
  const operation = activeProviderOperation(useTasks());
  const backgroundOperation = busy ? undefined : operation;
  const blocked = resourcesInUse || operationBusy || removing !== null || !!backgroundOperation;
  const lockReason = resourcesInUse ? t('ui.stopSessionsBeforeRuntime') : blocked ? runtimeAutoCopy[locale].operationLocked : undefined;
  const removalAllowed = !resourcesInUse && !removalBlocked && removing === null
    && (!busy || installing) && (!backgroundOperation || backgroundOperation.downloadKind === 'runtime');
  const removalLockReason = resourcesInUse ? t('ui.stopSessionsBeforeRuntime') : removalAllowed ? undefined : runtimeAutoCopy[locale].operationLocked;
  const operationLock = useRef<{ cancelRequested: boolean } | null>(null);
  const [cancellable, setCancellable] = useState(false);
  const [progress, setProgress] = useState(''); const [revision, setRevision] = useState(0);
  const inventoryRevision = useRuntimeInventoryRevision();
  const runtimesByProvider = useMemo(() => {
    const grouped = new Map<string, api.RuntimeInstance[]>();
    for (const runtime of runtimes) {
      const owned = grouped.get(runtime.provider);
      if (owned) owned.push(runtime);
      else grouped.set(runtime.provider, [runtime]);
    }
    return grouped;
  }, [runtimes]);
  useEffect(() => {
    if (!active) return;
    let current = true;
    void Promise.all([api.providerCatalog(), api.providerRuntimes()]).then(([catalog, runtimes]) => { if (current) { setCatalog(catalog); setRuntimes(runtimes); } }).catch(cause => { if (current) setError(errorMessage(cause)); });
    return () => { current = false; };
  }, [active, revision, refreshRevision, inventoryRevision]);
  const panelBusy = busy || removing !== null;
  useEffect(() => { onBusyChange?.(panelBusy); }, [panelBusy, onBusyChange]);
  useEffect(() => {
    if ((!active && !busy) || !api.isNativeRuntimeAvailable()) return;
    let closed = false; let unlisten: (() => void) | undefined;
    void api.onProviderInstallProgress(progress => {
      if (closed || !operationLock.current) return;
      const phase = translate.current(`ui.${buildPhaseLabelKey(progress.phase)}`);
      setProgress(`${phase}: ${progress.line}`);
      updateTask(TASK_ID, { phase, detail: progress.line });
    }).then(stop => { if (closed) stop(); else unlisten = stop; }).catch(cause => { if (!closed) setError(errorMessage(cause)); });
    return () => { closed = true; unlisten?.(); };
  }, [active, busy]);
  const cancelOperation = async (currentOperation = operationLock.current) => {
    if (!currentOperation || operationLock.current !== currentOperation || currentOperation.cancelRequested) return;
    currentOperation.cancelRequested = true;
    setError('');
    updateTask(TASK_ID, { state: 'cancelling', detail: undefined });
    try { await api.rtCancel(); }
    catch (cause) {
      if (operationLock.current !== currentOperation) return;
      const message = errorMessage(cause);
      currentOperation.cancelRequested = false;
      updateTask(TASK_ID, { state: 'running', detail: message });
      setError(message);
    }
  };
  const run = async (label: string, operation: () => Promise<unknown>, options: { cancellable?: boolean; notifyDownload?: boolean; inventory?: boolean; install?: boolean } = {}) => {
    if (operationLock.current || blocked || activeProviderOperation()) return;
    const currentOperation = { cancelRequested: false };
    operationLock.current = currentOperation;
    setBusy(true); setCancellable(options.cancellable ?? false); setInstalling(options.install ?? false); setError(''); setProgress(''); setResult('');
    registerTask({ id: TASK_ID, kind: 'runtime', label, interruptible: true,
      ...(options.cancellable ? { cancel: () => cancelOperation(currentOperation) } : {}),
      ...(options.notifyDownload ? { downloadKind: 'runtime' as const, notifyOnComplete: 'download' as const } : {}) });
    try { await operation(); setRevision(value => value + 1); if (options.inventory) notifyRuntimeInventoryChanged(); finishTask(TASK_ID, 'completed'); }
    catch (cause) {
      const message = errorMessage(cause);
      const cancelled = isIpcErrorKind(cause, 'cancelled');
      if (!cancelled) setError(message);
      finishTask(TASK_ID, cancelled ? 'cancelled' : 'failed', message);
    }
    finally { operationLock.current = null; setBusy(false); setCancellable(false); setInstalling(false); }
  };
  const runPortableExport = (providerId: api.ProviderId, runtimeId: string, label: string) =>
    void run(label, async () => {
      const info = await api.providerPortableExport(providerId, runtimeId);
      setResult(`${t('ui.exportProviderRuntimeBundle')} · ${info.wheels}: ${info.path} · SHA-256 ${info.archive_sha256}`);
    }, { cancellable: true });
  const runPortableImport = (label: string) =>
    void run(label, async () => {
      const imported = await api.providerPortableImport();
      setResult(`${t('ui.importProviderRuntimeBundle')} · ${providerDisplayName(imported.provider)} · ${imported.id}`);
    }, { cancellable: true, inventory: true });
  const removeRuntime = async (runtime: api.RuntimeInstance) => {
    if (removalLock.current || !removalAllowed) return;
    removalLock.current = true;
    setRemoving(runtime.id); setError('');
    try {
      await api.providerRemove(runtime.provider, runtime.id);
      await onRemoved?.();
      setRevision(value => value + 1);
      notifyRuntimeInventoryChanged();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      removalLock.current = false;
      setRemoving(null);
      setPendingRemoval(null);
    }
  };
  const requestRemoval = (runtime: api.RuntimeInstance) => {
    if (!removalAllowed) return;
    if (shouldConfirmDestructive()) setPendingRemoval(runtime);
    else void removeRuntime(runtime);
  };
  const headingId = useId();
  const managed = !selectedProvider || !isExternalProvider(selectedProvider);
  return <section className="app-card provider-env" aria-labelledby={headingId}>
    <h3 id={headingId} className="app-section-title">{copy.environment}</h3>
    {lockReason && <FeedbackBanner tone="info">{lockReason}</FeedbackBanner>}
    {catalog.filter(provider => provider.id !== 'llama.cpp' && (!selectedProvider || provider.id === selectedProvider)).map(provider => {
      const providerRuntimes = runtimesByProvider.get(provider.id) ?? [];
      const external = isExternalProvider(provider.id);
      const name = providerDisplayName(provider.id, provider.id === 'vllm' ? provider : undefined);
      return <div key={provider.id} className="provider-env__provider">
      <div className="provider-env__provider-header">
        <div className="provider-env__identity">
          <h4 className="provider-env__name">{name} · {provider.managed_variant ?? provider.server}</h4>
          {provider.availability.supported && provider.availability.detail && <p className="app-section-hint">{provider.availability.detail}</p>}
          {!provider.availability.supported && <p className="provider-env__unsupported">{copy.unsupported} {provider.availability.detail}</p>}
          {external && <p className="app-section-hint">{runtimeAdapterCopy[locale].capabilities}</p>}
        </div>
        {!external && <div className="app-page-actions">
          <button type="button" className="app-button app-button--primary" disabled={busy || blocked || !provider.availability.supported} title={lockReason ?? (!provider.availability.supported ? `${copy.unsupported} ${provider.availability.detail}`.trim() : undefined)} onClick={() => void run(installCopy.installing(name), () => api.providerInstall(provider.id), { cancellable: true, notifyDownload: true, inventory: true, install: true })}>{installCopy.install(name, provider.availability.supported ? provider.managed_version : undefined)}</button>
        </div>}
      </div>
      {!external && provider.availability.supported && <>
        <p className="app-section-hint">{installCopy.automatic}</p>
        <details className="provider-env__advanced">
          <summary>{installCopy.advanced}</summary>
          <p className="app-section-hint">{installCopy.advancedHint}</p>
          <label className="provider-env__field"><span>{copy.python}</span><input className="app-input" value={python} onChange={event => setPython(event.target.value)} disabled={busy} autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} /></label>
          <div className="app-page-actions">
            <button type="button" className="app-button app-button--secondary app-button--sm" disabled={busy || blocked || !python.trim()} title={lockReason} onClick={() => void run(installCopy.installing(name), () => api.providerInstall(provider.id, python.trim()), { cancellable: true, notifyDownload: true, inventory: true, install: true })}>{installCopy.installWith}</button>
            <button type="button" className="app-button app-button--secondary app-button--sm" disabled={busy || blocked || !python.trim()} title={lockReason} onClick={() => void run(`${provider.engine} · ${copy.register}`, () => api.providerRegister(provider.id, python.trim()), { inventory: true })}>{copy.register}</button>
          </div>
        </details>
      </>}
      <div className="provider-runtime-list" role="group" aria-label={`${name} · ${copy.runtime}`}>
      {providerRuntimes.map(runtime => <div key={runtime.id} className="app-list-row provider-runtime-row">
        <span className="provider-runtime-row__identity">
          <strong>{runtimeInstanceLabel(runtime, locale)}</strong>
          <Badge tone={runtime.available ? 'info' : 'warning'}>{runtime.available ? (external ? adapterCatalogCopy[locale].runtimeFound : copy.ready) : copy.notReady}</Badge>
          {runtime.problems.length > 0 && <small>{runtime.problems.join('; ')}</small>}
        </span>
        <div className="app-page-actions">
          {!external && <button type="button" className="app-button app-button--secondary app-button--sm" disabled={busy || blocked} title={lockReason} onClick={() => runPortableExport(provider.id, runtime.id, `${provider.engine} · ${t('ui.exportProviderRuntimeBundle')}`)}>{t('ui.exportProviderRuntimeBundle')}</button>}
          <button type="button" className="app-button app-button--ghost app-button--danger app-button--sm" disabled={!removalAllowed} title={removalLockReason} onClick={() => requestRemoval(runtime)}>{copy.remove}</button>
        </div>
      </div>)}
      {providerRuntimes.length === 0 && <p className="app-section-hint">{copy.noRuntimes}</p>}
      </div>
    </div>;
    })}
    {managed && <div className="app-page-actions provider-env__footer">
      <button type="button" className="app-button app-button--secondary" disabled={busy || blocked} title={lockReason} onClick={() => runPortableImport(t('ui.importProviderRuntimeBundle'))}>{t('ui.importProviderRuntimeBundle')}</button>
    </div>}
    {(cancellable || progress || result) && <div className="provider-env__status">
      {progress && <pre role="status" className="provider-env__progress">{progress}</pre>}
      {result && <p role="status" data-testid="portable-result" className="provider-env__result">{result}</p>}
      {cancellable && <LocalTaskCancelButton taskId={TASK_ID} onClick={() => void cancelOperation()} className="app-button app-button--danger">{t('common.cancel')}</LocalTaskCancelButton>}
    </div>}
    {error && <FeedbackBanner tone="error">{error}</FeedbackBanner>}
    <ConfirmDialog open={pendingRemoval !== null} title={t('ui.removeRuntimeTitle')} confirmLabel={copy.remove}
      busy={removing !== null} confirmDisabled={!removalAllowed && removing === null} onConfirm={() => { if (pendingRemoval) void removeRuntime(pendingRemoval); }}
      onCancel={() => { if (removing === null) setPendingRemoval(null); }}
      description={pendingRemoval ? <div className="runtime-removal-notice">
        <p>{normalizeDisplayText(`${providerDisplayName(pendingRemoval.provider)} · ${runtimeInstanceLabel(pendingRemoval, locale)}`)}</p>
        <p>{pendingRemoval.installation === 'managed' ? removalCopy.removeManaged : removalCopy.removeExternal}</p>
        <p className="app-section-hint">{removalCopy.removeSavedSelections}</p>
        {removalReferences.length > 0 && <>
          <p className="app-section-hint">{removalCopy.removeAffected}</p>
          <RuntimeRemovalTargets t={t} references={removalReferences} />
        </>}
        {removalLockReason && removing === null && <p>{removalLockReason}</p>}
      </div> : ''} />
  </section>;
}
