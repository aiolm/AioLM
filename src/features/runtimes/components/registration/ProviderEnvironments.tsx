import { runtimeAdapterCopy } from '../../copy/runtimeAdapterCopy';
import { Fragment, useEffect, useId, useMemo, useRef, useState } from 'react';
import * as api from '@/shared/api';
import { useI18n } from '@/shared/i18n/i18n';
import { providerCopy } from '@/shared/i18n/copy/providerCopy';
import { managedInstallCopy } from '../../copy/managedInstallCopy';
import FeedbackBanner from '@/shared/components/feedback/FeedbackBanner';
import { finishTask, registerTask, updateTask, useTasks } from '@/shared/state/taskRegistry';
import { LocalTaskCancelButton } from '@/shared/components/tasks/TaskCancellation';
import Badge from '@/shared/components/display/Badge';
import { providerDisplayName, isExternalProvider } from '@/shared/api/providers';
import { notifyRuntimeInventoryChanged, useRuntimeInventoryRevision } from '@/shared/runtime/runtimeInventoryEvents';
import { buildPhaseLabelKey } from '@/shared/runtime/runtimeUtils';
import { adapterCatalogCopy } from '../../copy/adapterCatalogCopy';
import { runtimeInstanceParts } from '@/shared/i18n/copy/runtimeInstanceCopy';
import ConfirmDialog from '@/shared/components/feedback/ConfirmDialog';
import { providerRuntimeReferences } from '../../lib/runtimeReferences';
import { RuntimeRemovalTargets } from '../RuntimeRemovalNotice';
import { normalizeDisplayText } from '@/shared/lib/displayPaths';
import { runtimeAutoCopy } from '../../copy/runtimeAutoCopy';
import { errorMessage } from '@/shared/api/errors';
import { formatRuntimeError } from '@/shared/runtime/runtimeErrorText';
import { isIpcErrorKind } from '@/shared/api/ipcError';
import { activeProviderOperation, PROVIDER_ENVIRONMENT_TASK_ID as TASK_ID } from '../../lib/registration/providerOperations';

export default function ProviderEnvironments({ active, provider: selectedProvider, initialCatalog, initialRuntimes, revision: refreshRevision = 0, cfg, runtimeInUse = () => false, operationBusy = false, removalBlocked = operationBusy, onBusyChange, onRemoved }: { active: boolean; provider?: api.ProviderId; initialCatalog?: api.ProviderDescription[]; initialRuntimes?: api.RuntimeInstance[]; revision?: number; cfg?: api.AppConfig | null; /** Whether a model runs or loads from this runtime, which then cannot be removed. Installs, registrations and transfers never wait for models. */ runtimeInUse?: (provider: string, runtimeId: string) => boolean; operationBusy?: boolean; /** Runtime work elsewhere that keeps runtimes from being removed; a download install does not. */ removalBlocked?: boolean; onBusyChange?: (busy: boolean) => void; onRemoved?: () => Promise<void> | void }) {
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
  const blocked = operationBusy || removing !== null || !!backgroundOperation;
  const lockReason = blocked ? runtimeAutoCopy[locale].operationLocked : undefined;
  const removalAllowed = !removalBlocked && removing === null
    && (!busy || installing) && (!backgroundOperation || backgroundOperation.downloadKind === 'runtime');
  // Why this runtime cannot be removed now: a model on it, then other runtime work.
  const removalHold = (runtime: api.RuntimeInstance) => runtimeInUse(runtime.provider, runtime.id)
    ? t('ui.runtimeInUse')
    : removalAllowed ? undefined : runtimeAutoCopy[locale].operationLocked;
  const pendingRemovalHold = pendingRemoval ? removalHold(pendingRemoval) : undefined;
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
      setResult([
        t('ui.exportProviderRuntimeBundle'),
        `${info.path} (${info.wheels})`,
        `SHA-256: ${info.archive_sha256}`,
      ].join('\n'));
    }, { cancellable: true });
  const runPortableImport = (label: string) =>
    void run(label, async () => {
      const imported = await api.providerPortableImport();
      setResult([
        t('ui.importProviderRuntimeBundle'),
        providerDisplayName(imported.provider),
        imported.id,
      ].join('\n'));
    }, { cancellable: true, inventory: true });
  const removeRuntime = async (runtime: api.RuntimeInstance) => {
    if (removalLock.current || removalHold(runtime)) return;
    removalLock.current = true;
    setRemoving(runtime.id); setError('');
    try {
      await api.providerRemove(runtime.provider, runtime.id);
      await onRemoved?.();
      setRevision(value => value + 1);
      notifyRuntimeInventoryChanged();
    } catch (cause) {
      // A model that started on this runtime meanwhile comes back coded.
      setError(formatRuntimeError(locale, cause));
    } finally {
      removalLock.current = false;
      setRemoving(null);
      setPendingRemoval(null);
    }
  };
  const requestRemoval = (runtime: api.RuntimeInstance) => {
    if (removalHold(runtime)) return;
    setPendingRemoval(runtime);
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
          <h4 className="provider-env__name">
            <span>{name}</span>{' '}
            <span className="provider-env__variant">{provider.managed_variant ?? provider.server}</span>
          </h4>
          {provider.availability.supported && provider.availability.detail && <p className="app-section-hint">{provider.availability.detail}</p>}
          {!provider.availability.supported && (
            <p className="provider-env__unsupported">
              <span>{copy.unsupported}</span>
              {provider.availability.detail && <span className="provider-env__unsupported-detail">{provider.availability.detail}</span>}
            </p>
          )}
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
            <button type="button" className="app-button app-button--secondary app-button--sm" data-icon="download" disabled={busy || blocked || !python.trim()} title={lockReason} onClick={() => void run(installCopy.installing(name), () => api.providerInstall(provider.id, python.trim()), { cancellable: true, notifyDownload: true, inventory: true, install: true })}>{installCopy.installWith}</button>
            <button type="button" className="app-button app-button--secondary app-button--sm" data-icon="add" disabled={busy || blocked || !python.trim()} title={lockReason} onClick={() => void run(`${provider.engine} · ${copy.register}`, () => api.providerRegister(provider.id, python.trim()), { inventory: true })}>{copy.register}</button>
          </div>
        </details>
      </>}
      <div className="provider-runtime-list" role="group" aria-label={`${name} · ${copy.runtime}`}>
      {providerRuntimes.map(runtime => {
        const parts = runtimeInstanceParts(runtime, locale);
        return (
          <div key={runtime.id} className="app-list-row provider-runtime-row">
            <span className="provider-runtime-row__identity">
              <span className="provider-runtime-row__name">
                <strong>{parts.lines[0]}</strong>
                {parts.lines.slice(1).map((line, index) => (
                  <Fragment key={index}>{' '}<small className="provider-runtime-row__sub">{line}</small></Fragment>
                ))}
              </span>
              <Badge tone={runtime.available ? 'info' : 'warning'}>{runtime.available ? (external ? adapterCatalogCopy[locale].runtimeFound : copy.ready) : copy.notReady}</Badge>
              {runtime.problems.length > 0 && (
                <ul className="provider-runtime-row__problems">
                  {runtime.problems.map((problem, index) => (
                    <li key={index}>{problem}</li>
                  ))}
                </ul>
              )}
            </span>
            <div className="app-page-actions">
              {!external && <button type="button" className="app-button app-button--secondary app-button--sm" data-icon="download" disabled={busy || blocked} title={lockReason} onClick={() => runPortableExport(provider.id, runtime.id, `${provider.engine} · ${t('ui.exportProviderRuntimeBundle')}`)}>{t('ui.exportProviderRuntimeBundle')}</button>}
              <button type="button" className="app-button app-button--ghost app-button--danger app-button--sm" data-icon="delete" disabled={!!removalHold(runtime)} title={removalHold(runtime)} onClick={() => requestRemoval(runtime)}>{copy.remove}</button>
            </div>
          </div>
        );
      })}
      {providerRuntimes.length === 0 && <p className="app-section-hint">{copy.noRuntimes}</p>}
      </div>
    </div>;
    })}
    {managed && <div className="app-page-actions provider-env__footer">
      <button type="button" className="app-button app-button--secondary" data-icon="upload" disabled={busy || blocked} title={lockReason} onClick={() => runPortableImport(t('ui.importProviderRuntimeBundle'))}>{t('ui.importProviderRuntimeBundle')}</button>
    </div>}
    {(cancellable || progress || result) && <div className="provider-env__status">
      {progress && <pre role="status" className="provider-env__progress">{progress}</pre>}
      {result && (
        <div role="status" data-testid="portable-result" className="provider-env__result">
          {result.split('\n').map((line, index) => (
            <p key={index} className="m-0">{line}</p>
          ))}
        </div>
      )}
      {cancellable && <LocalTaskCancelButton taskId={TASK_ID} onClick={() => void cancelOperation()} className="app-button app-button--danger">{t('common.cancel')}</LocalTaskCancelButton>}
    </div>}
    {error && <FeedbackBanner tone="error">{error}</FeedbackBanner>}
    <ConfirmDialog open={pendingRemoval !== null} title={t('ui.removeRuntimeTitle')} confirmLabel={copy.remove}
      busy={removing !== null} confirmDisabled={!!pendingRemovalHold && removing === null} onConfirm={() => { if (pendingRemoval) void removeRuntime(pendingRemoval); }}
      onCancel={() => { if (removing === null) setPendingRemoval(null); }}
      description={pendingRemoval ? <div className="runtime-removal-notice">
        <div className="runtime-removal-notice__target">
          <p><strong>{normalizeDisplayText(providerDisplayName(pendingRemoval.provider))}</strong></p>
          {runtimeInstanceParts(pendingRemoval, locale).lines.map((line, index) => (
            <p key={index}>{normalizeDisplayText(line)}</p>
          ))}
        </div>
        <p>{pendingRemoval.installation === 'managed' ? removalCopy.removeManaged : removalCopy.removeExternal}</p>
        <p className="app-section-hint">{removalCopy.removeSavedSelections}</p>
        {removalReferences.length > 0 && <>
          <p className="app-section-hint">{removalCopy.removeAffected}</p>
          <RuntimeRemovalTargets t={t} references={removalReferences} />
        </>}
        {pendingRemovalHold && removing === null && <p>{pendingRemovalHold}</p>}
      </div> : ''} />
  </section>;
}
