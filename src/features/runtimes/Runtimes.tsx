import './runtimes.css';
import ExternalRuntimeRegistration from './components/registration/ExternalRuntimeRegistration';
import PanelFeedback from "@/shared/components/feedback/PanelFeedback";
import StableLabel from "@/shared/components/display/StableLabel";
import { LocalTaskCancelButton } from "@/shared/components/tasks/TaskCancellation";
import type { AppStore } from "@/shared/state/store";
import ConfirmDialog from "@/shared/components/feedback/ConfirmDialog";
import Switch from "@/shared/components/controls/Switch";
import FeedbackBanner from "@/shared/components/feedback/FeedbackBanner";
import { useI18n } from "@/shared/i18n/i18n";
import { normalizeDisplayPath, normalizeDisplayText } from "@/shared/lib/displayPaths";
import { executionText } from "@/shared/i18n/copy/executionCopy";
import { adapterCatalogCopy, fillAdapterCopy } from './copy/adapterCatalogCopy';
import { runtimeInstanceParts } from '@/shared/i18n/copy/runtimeInstanceCopy';
import Badge from '@/shared/components/display/Badge';
import { useRuntimesController } from "./hooks/useRuntimesController";
import { computeVisibleRows, deviceSummaryOf } from "./lib/runtimeRowPresentation";
import RuntimeDeviceCard from "./components/RuntimeDeviceCard";
import RuntimePullRequestCard from "./components/RuntimePullRequestCard";
import RuntimePortableBundle from "./components/RuntimePortableBundle";
import RuntimeBackendList from "./components/RuntimeBackendList";
import PullRequestProvenance from "./components/RuntimePullRequestProvenance";
import RuntimeRemovalNotice from "./components/RuntimeRemovalNotice";
import { runtimeReferences } from "./lib/runtimeReferences";
import ProviderEnvironments from './components/registration/ProviderEnvironments';
import AdapterCatalogList from './components/registration/AdapterCatalogList';
import EntrypointRegistration from './components/registration/EntrypointRegistration';
import AutomaticRuntimeConnection from './components/registration/AutomaticRuntimeConnection';
import { providerCatalog, providerRuntimes } from '@/shared/api/index';
import { isExternalProvider, providerDisplayName, type ProviderDescription, type RuntimeInstance } from '@/shared/api/providers';
import { useEffect, useId, useRef, useState } from 'react';
import type { ProviderId } from '@/shared/api/providers';
import { notifyRuntimeInventoryChanged, useRuntimeInventoryRevision } from '@/shared/runtime/runtimeInventoryEvents';
import { useModelSettings } from '@/shared/state/modelSettingsContext';
import { settingsFlowCopy } from '@/shared/i18n/copy/settingsFlowCopy';
import { runtimeAutoCopy } from './copy/runtimeAutoCopy';
import { isServerBusy } from '@/shared/runtime/serverLifecycle';
import { sessionStatusLabel } from '@/shared/runtime/sessionUtils';

export type { BackendRow } from "./lib/runtimesHelpers";

type View = { kind: 'inventory' } | { kind: 'add' } | { kind: 'adapter'; id: ProviderId };
type FocusTarget = 'context' | 'wizard' | 'add' | 'registered' | { adapter: ProviderId };

function BackIcon() {
  return <svg aria-hidden="true" viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M12 4 6 10l6 6" /></svg>;
}

/** Opens on the full engine inventory. An explicit request without a provider
 * restores that inventory even if the page is already showing an engine.
 * Provider-specific requests remain independent of execution selection. */
export default function RuntimesPanel({ store, active = true, onOpenProfiles, onOpenLibrary, engineRequest, onBusyChange }: { store: AppStore; active?: boolean; onOpenProfiles?: () => void; onOpenLibrary?: () => void; engineRequest?: { provider?: ProviderId; revision: number }; onBusyChange?: (busy: boolean) => void }) {
  const { t, locale } = useI18n();
  const copy = adapterCatalogCopy[locale];
  const autoCopy = runtimeAutoCopy[locale];
  const modelSettings = useModelSettings();
  const addHeadingId = useId();
  const overviewHeadingId = useId();
  const [view, setView] = useState<View>(() => engineRequest?.provider ? { kind: 'adapter', id: engineRequest.provider } : { kind: 'inventory' });
  const handledRequest = useRef(engineRequest?.revision);
  const wasActive = useRef(active);
  const pendingInventoryReturn = useRef(false);
  const focusTarget = useRef<FocusTarget | null>(null);
  const contextHeading = useRef<HTMLHeadingElement>(null);
  const wizardHeading = useRef<HTMLHeadingElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const registeredRef = useRef<HTMLDivElement>(null);
  const inventoryRef = useRef<HTMLDivElement>(null);
  const [providerRevision, setProviderRevision] = useState(0);
  const [providerBusy, setProviderBusy] = useState(false);
  const [wizardBusy, setWizardBusy] = useState(false);
  const [autoBusy, setAutoBusy] = useState(false);
  const [manifestBusy, setManifestBusy] = useState(false);
  const adapterBusy = autoBusy || wizardBusy || manifestBusy;
  const [wizardOpened, setWizardOpened] = useState(false);
  const [wizardKey, setWizardKey] = useState(0);
  const [registered, setRegistered] = useState<{ engine: ProviderId; name: string; runtime: string } | null>(null);
  const wizardFinished = useRef(false);
  const selected = view.kind === 'adapter' ? view.id : null;
  const llama = selected === 'llama.cpp';
  const rt = useRuntimesController(store, active, llama);
  const { visibleRows, hiddenCount } = computeVisibleRows(rt.rows, rt.device, rt.showAll);
  const activePrProgress = rt.activePrBackend ? rt.rows.find((row) => row.backend === rt.activePrBackend)?.progress : null;
  const deviceSummary = deviceSummaryOf(locale, rt.device);
  const busy = rt.ownedRuntimeBusy || providerBusy || adapterBusy;
  const operationBusy = busy || rt.prReviewBusy || rt.uninstallBusy || rt.cancelBusy;
  useEffect(() => { onBusyChange?.(operationBusy); }, [operationBusy, onBusyChange]);
  const inventoryRevision = useRuntimeInventoryRevision();
  const [inventory, setInventory] = useState<{ catalog: ProviderDescription[]; runtimes: RuntimeInstance[]; loaded: boolean; error: string }>({ catalog: [], runtimes: [], loaded: false, error: '' });
  useEffect(() => {
    if (!active) return;
    let current = true;
    // After a registration the catalog must not reuse a request started before it.
    void Promise.all([providerCatalog(providerRevision > 0), providerRuntimes()]).then(([catalog, runtimes]) => {
      if (current) setInventory({ catalog, runtimes, loaded: true, error: '' });
    }).catch(cause => { if (current) setInventory(previous => ({ ...previous, loaded: true, error: cause instanceof Error ? cause.message : String(cause) })); });
    return () => { current = false; };
  }, [active, providerRevision, inventoryRevision]);

  // Explicit requests may target one engine or the whole inventory. Ordinary
  // return navigation also shows the inventory; requests wait for owned work.
  useEffect(() => {
    const returned = active && !wasActive.current;
    wasActive.current = active;
    if (returned) pendingInventoryReturn.current = true;
    if (!active || busy) return;
    if (engineRequest && engineRequest.revision !== handledRequest.current) {
      handledRequest.current = engineRequest.revision;
      pendingInventoryReturn.current = false;
      setView(engineRequest.provider ? { kind: 'adapter', id: engineRequest.provider } : { kind: 'inventory' });
    } else if (pendingInventoryReturn.current) {
      pendingInventoryReturn.current = false;
      setView(current => (current.kind === 'adapter' ? { kind: 'inventory' } : current));
    }
  }, [active, busy, engineRequest]);

  useEffect(() => {
    const target = focusTarget.current;
    focusTarget.current = null;
    if (!target) return;
    if (target === 'context') contextHeading.current?.focus();
    else if (target === 'wizard') wizardHeading.current?.focus();
    else if (target === 'add') addButton.current?.focus();
    // Register is replaced at the end of a long review, so focus (and the
    // scroll that follows it) moves to the result above, unless it arrived
    // while the page was hidden.
    else if (target === 'registered') { if (active) registeredRef.current?.focus(); }
    else [...(inventoryRef.current?.querySelectorAll<HTMLButtonElement>('[data-adapter]') ?? [])].find(button => button.dataset.adapter === target.adapter)?.focus();
  }, [view, registered, active]);

  const openAdapter = (id: ProviderId) => { if (busy) return; focusTarget.current = 'context'; setView({ kind: 'adapter', id }); };
  const openAdd = () => {
    if (wizardFinished.current) { wizardFinished.current = false; setRegistered(null); setWizardKey(value => value + 1); }
    setWizardOpened(true); focusTarget.current = 'wizard'; setView({ kind: 'add' });
  };
  const backToInventory = () => {
    if (busy) return;
    focusTarget.current = view.kind === 'adapter' ? { adapter: view.id } : 'add';
    setView({ kind: 'inventory' });
  };
  // The catalog names an engine after one of its builds, so the announcement
  // keeps the identity the registration itself returned.
  const onRegistered = (engine: ProviderId, { runtime_id, display_name }: { runtime_id: string; display_name: string }) => {
    wizardFinished.current = true; focusTarget.current = 'registered'; setRegistered({ engine, name: display_name, runtime: runtime_id }); setProviderRevision(value => value + 1);
  };
  const registeredTitle = registered ? fillAdapterCopy(copy.registeredTitle, { engine: `${registered.name} · ${registered.runtime}` }) : '';
  const description = selected ? inventory.catalog.find(item => item.id === selected) : undefined;
  const empty = inventory.loaded && !inventory.error && inventory.runtimes.length === 0;
  const backButton = (disabled: boolean) => <button type="button" className="app-button app-button--ghost app-button--sm adapter-back" disabled={disabled} onClick={backToInventory}><BackIcon />{copy.back}</button>;
  // Keep the Add action mounted in the toolbar as loading and empty guidance change.
  const addAction = <button ref={addButton} type="button" className="app-button app-button--primary" disabled={busy} onClick={openAdd}>{copy.add}</button>;

  return (
    <div className="app-page-scroll runtimes-page relative flex h-full min-h-0 flex-col">
      <header className="app-page-header">
        <div>
          <h1 className="app-page-title">{executionText[locale].manageRuntime}</h1>
          <p className="app-page-description">{t("ui.runtimesIntro")}</p>
        </div>
        <div className="app-page-actions">
          {modelSettings?.suspended && <button type="button" className="app-button app-button--secondary" disabled={operationBusy} onClick={modelSettings.resume}>{settingsFlowCopy[locale].backSettings}</button>}
          {llama && rt.bundleBusy
            ? <LocalTaskCancelButton taskId="runtime-operation" pending={rt.cancelBusy} onClick={() => void rt.cancelInstall()} disabled={rt.cancelBusy} className="app-button app-button--danger shrink-0"><StableLabel value={rt.cancelBusy ? t("ui.cancelling") : t("ui.cancelRuntimeBundle")} labels={[t("ui.cancelling"), t("ui.cancelRuntimeBundle")]} /></LocalTaskCancelButton>
            : <button type="button" onClick={() => { if (llama) void rt.refresh(true); else setProviderRevision(value => value + 1); }} disabled={rt.runtimeBusy || providerBusy || adapterBusy} className="app-button app-button--secondary shrink-0 runtime-refresh">
                <svg aria-hidden="true" viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M16 10a6 6 0 1 1-1.76-4.24M16 4v3.5h-3.5" /></svg>
                {llama ? (rt.loadError ? t("panel.retry") : t("ui.refreshRemote")) : copy.refresh}
              </button>}
        </div>
      </header>

      {registered && view.kind !== 'adapter' && (
        <div ref={registeredRef} tabIndex={-1} role="group" aria-label={registeredTitle}>
          <FeedbackBanner tone="success" title={registeredTitle} className="mb-4" onDismiss={() => setRegistered(null)}>
            <p>{copy.registeredNext}</p>
            <span className="app-page-actions adapter-next">
              <button type="button" className="app-button app-button--primary app-button--sm" onClick={() => { setRegistered(null); openAdapter(registered.engine); }}>{fillAdapterCopy(copy.openEngine, { engine: registered.name })}</button>
              {onOpenProfiles && <button type="button" className="app-button app-button--secondary app-button--sm" onClick={onOpenProfiles}>{copy.openProfiles}</button>}
              <button type="button" className="app-button app-button--secondary app-button--sm" onClick={openAdd}>{copy.addAnother}</button>
            </span>
          </FeedbackBanner>
        </div>
      )}

      <div className={`runtimes-workspace${view.kind !== 'inventory' ? ' is-detail-open' : ''}`}>
        {/* The inventory stays visible beside detail on wide workspaces so switching engines takes one click. */}
        <div ref={inventoryRef} className="runtimes-main runtimes-inventory runtimes-rail">
          {inventory.error && <FeedbackBanner tone="error" action={{ label: t("panel.retry"), onClick: () => setProviderRevision(value => value + 1) }}>{`${copy.loadError} ${normalizeDisplayText(inventory.error)}`}</FeedbackBanner>}
          <AdapterCatalogList catalog={inventory.catalog} runtimes={inventory.runtimes} selectedId={selected} loading={!inventory.loaded} disabled={busy} onOpen={openAdapter} action={addAction} />
        </div>

        <div className="runtimes-stage">
          {view.kind === 'inventory' && (
            empty ? (
              <section className="app-card adapter-add" aria-labelledby={addHeadingId}>
                <h2 id={addHeadingId} className="app-section-title">{copy.addTitle}</h2>
                <p className="app-section-hint">{copy.addEmptyHint}</p>
                <ol className="adapter-journey" aria-label={copy.journey}>
                  {copy.journeySteps.map((step, index) => <li key={step}><span className="adapter-journey__index" aria-hidden="true">{index + 1}</span>{step}</li>)}
                </ol>
              </section>
            ) : inventory.loaded && !inventory.error ? (
              <section className="app-card runtimes-overview" aria-labelledby={overviewHeadingId}>
                <h2 id={overviewHeadingId} className="app-section-title">{t("ui.runtimeInstalledHeading")}</h2>
                {inventory.runtimes.length > 0 && (
                  <ul className="runtimes-overview__list">
                    {inventory.runtimes.map((runtime) => {
                      const parts = runtimeInstanceParts(runtime, locale);
                      return (
                        <li key={`${runtime.provider}:${runtime.id}`} className="runtimes-overview__item">
                          <div className="runtimes-overview__item-head">
                            <strong>{runtime.engine}</strong>
                            <Badge tone={runtime.available ? 'info' : 'warning'}>{parts.lines[0]}</Badge>
                          </div>
                          <div className="runtimes-overview__item-meta">
                            {parts.lines.slice(1).map((line, index) => (
                              <span key={index}>{line}</span>
                            ))}
                            <span>{copy.server}: {runtime.server}</span>
                            {runtime.location && <code title={normalizeDisplayPath(runtime.location)}>{normalizeDisplayPath(runtime.location)}</code>}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            ) : null
          )}

      {wizardOpened && (
        <div className="runtimes-main runtimes-wizard" hidden={view.kind !== 'add'}>
          <div className="adapter-context">{backButton(adapterBusy)}</div>
          {(rt.serverRunning || rt.runtimeBusy || providerBusy || manifestBusy || wizardBusy) && <FeedbackBanner tone="info">
            <div className="runtime-session-lock">
            {rt.serverRunning && <>
              <p>{autoCopy.sessionsLocked}</p>
              {(isServerBusy(store.status.state) || rt.sessionsInUse.length > 0) && <ul className="runtime-session-lock__list list-disc pl-5">
                {isServerBusy(store.status.state) && <li className="runtime-session-lock__item"><span>{autoCopy.defaultSession}</span><Badge tone="warning">{executionText[locale][sessionStatusLabel(store.status.state)]}</Badge></li>}
                {rt.sessionsInUse.filter(session => session.id !== 'default' || !isServerBusy(store.status.state)).map(session => <li key={session.id} className="runtime-session-lock__item">
                  <span>{normalizeDisplayText(session.id === 'default' ? autoCopy.defaultSession : store.cfg?.sessions?.find(item => item.id === session.id)?.name || session.name || session.id)}</span>
                  <Badge tone="warning">{executionText[locale][sessionStatusLabel(session.state)]}</Badge>
                </li>)}
              </ul>}
              <p>{autoCopy.sessionsLockedHint}</p>
              {onOpenLibrary && <div><button type="button" className="app-button app-button--secondary app-button--sm" onClick={onOpenLibrary}>{autoCopy.openLibrary}</button></div>}
            </>}
            {(rt.runtimeBusy || providerBusy || manifestBusy || wizardBusy) && <p>{autoCopy.operationLocked}</p>}
            </div>
          </FeedbackBanner>}
          <AutomaticRuntimeConnection key={`auto-${wizardKey}`} titleRef={wizardHeading} locked={rt.serverRunning || rt.runtimeBusy || providerBusy || manifestBusy || wizardBusy}
            onConnected={result => {
              if (result.replaced?.length) void store.loadConfig();
              notifyRuntimeInventoryChanged();
              onRegistered(result.engine_id, result);
            }} onBusyChange={setAutoBusy} />
          <details className="runtime-advanced">
            <summary>{copy.advancedManual}</summary>
            <div className="runtime-advanced__body">
              <EntrypointRegistration key={wizardKey} cfg={store.cfg ?? undefined} locked={rt.serverRunning || rt.runtimeBusy || providerBusy || manifestBusy || autoBusy}
                onPublished={() => { setProviderRevision(value => value + 1); notifyRuntimeInventoryChanged(); }}
                onRegistered={(engine, identity) => { notifyRuntimeInventoryChanged(); onRegistered(engine, identity); }} onBusyChange={setWizardBusy} />
            </div>
          </details>
          <details className="runtime-advanced">
            <summary>{copy.advancedManifest}</summary>
            <div className="runtime-advanced__body">
              <ExternalRuntimeRegistration locked={rt.serverRunning || rt.runtimeBusy || providerBusy || wizardBusy || autoBusy} onRegistered={onRegistered} onBusyChange={setManifestBusy} />
            </div>
          </details>
        </div>
      )}

      {/* Engine detail reads top to bottom: which engine, the device it runs
          on, its backends or environments, then the quiet advanced tools. */}
      {selected && (
        <div className="runtimes-main runtimes-detail">
          <div className="adapter-context">
            {backButton(busy)}
            <div className="adapter-context__identity">
              <h2 ref={contextHeading} tabIndex={-1} className="app-section-title">{description?.engine ?? providerDisplayName(selected)}</h2>
              {description && <p className="app-section-hint">{description.kind === 'external-process' ? copy.customContext : copy.builtinContext}{` · ${description.managed_variant ?? description.server}`}</p>}
            </div>
          </div>
          {inventory.loaded && !inventory.error && !description && isExternalProvider(selected)
            ? <FeedbackBanner tone="warning">{copy.missing}</FeedbackBanner>
            : <>
          <RuntimeDeviceCard t={t} device={rt.device} deviceSummary={deviceSummary} />
          {!llama && <ProviderEnvironments active={active} provider={selected} initialCatalog={inventory.catalog} initialRuntimes={inventory.runtimes} revision={providerRevision} cfg={store.cfg} resourcesInUse={rt.serverRunning} operationBusy={rt.runtimeBusy || adapterBusy} removalBlocked={rt.exclusiveRuntimeBusy || adapterBusy} onBusyChange={setProviderBusy} onRemoved={() => { void store.loadConfig(); }} />}
          {llama && <>
          {rt.failure && rt.hasFailedRuntimeDownload && (
            <FeedbackBanner tone="error" title={t("error.wrong")} onDismiss={() => rt.setFailure(null)}>{rt.failure}</FeedbackBanner>
          )}
          <PanelFeedback>
            {rt.failure && !rt.hasFailedRuntimeDownload && <FeedbackBanner tone="error" title={t("error.wrong")} onDismiss={() => rt.setFailure(null)}>{rt.failure}</FeedbackBanner>}
            {rt.loadError && <FeedbackBanner tone="error">{`${t("ui.runtimeLookupFailed")}: ${normalizeDisplayText(rt.loadError)}`}</FeedbackBanner>}
          </PanelFeedback>
          {rt.flash && <FeedbackBanner tone="info" className="runtime-flash">{normalizeDisplayText(rt.flash)}</FeedbackBanner>}

          <div className="runtime-show-all">
            <Switch id="runtime-show-all" checked={rt.showAll} onChange={rt.toggleShowAll} aria-describedby={!rt.showAll && hiddenCount > 0 ? "runtime-hidden-count" : undefined} />
            <label htmlFor="runtime-show-all">{t("ui.showAllBackends")}</label>
            {!rt.showAll && hiddenCount > 0 && <span id="runtime-hidden-count" className="runtime-hidden-count">{t("ui.hiddenBackends", { count: hiddenCount })}</span>}
          </div>

          <RuntimeBackendList
            t={t}
            locale={locale}
            visibleRows={visibleRows}
            device={rt.device}
            modelHold={rt.modelHold}
            runtimeBusy={rt.runtimeBusy}
            removalBlocked={rt.removalBlocked}
            prBusy={rt.prBusy}
            bundleBusy={rt.bundleBusy}
            cancelBusy={rt.cancelBusy}
            downloadSpeedBps={rt.activeDownloadSpeedBps}
            onBlockedAction={(msg) => rt.setFailure(msg)}
            onCancelInstall={() => void rt.cancelInstall()}
            onInstall={(backend) => void rt.install(backend)}
            onUninstall={(backend, build) => void rt.uninstall(backend, build)}
          />

          <details className="runtime-advanced">
            <summary>{t("settings.advanced")}</summary>
            <div className="runtime-advanced__body">
              <RuntimePullRequestCard
                t={t}
                prBackend={rt.prBackend}
                setPrBackend={rt.setPrBackend}
                prBackendTouched={rt.prBackendTouched}
                prSource={rt.prSource}
                setPrSource={rt.setPrSource}
                prBusy={rt.prBusy}
                bundleBusy={rt.bundleBusy}
                prReviewBusy={rt.prReviewBusy}
                serverRunning={rt.serverRunning}
                rows={rt.rows}
                activePrProgress={activePrProgress}
                downloadSpeedBps={rt.activeDownloadSpeedBps}
                onReview={() => void rt.reviewPullRequest()}
              />
              <RuntimePortableBundle
                t={t}
                rows={rt.rows}
                bundleBusy={rt.bundleBusy}
                bundleProgress={rt.bundleProgress}
                runtimeBusy={rt.runtimeBusy}
                serverRunning={rt.serverRunning}
                onImport={() => void rt.importRuntime()}
                onExport={(backend, build) => void rt.exportRuntime(backend, build)}
              />
            </div>
          </details>
          </>}
          </>}
        </div>
      )}
        </div>
      </div>
      <ConfirmDialog
        open={rt.prPreview !== null}
        title={t("ui.prConfirmTitle")}
        description={rt.prPreview ? <PullRequestProvenance t={t} locale={locale} preview={rt.prPreview.preview} backend={rt.prPreview.backend} /> : ""}
        confirmLabel={t("ui.prConfirmAction")}
        tone="primary"
        confirmDisabled={rt.serverRunning || rt.runtimeBusy}
        busy={rt.prBusy}
        onConfirm={() => void rt.installPullRequest()}
        onCancel={() => { if (!rt.prBusy) rt.setPrPreview(null); }}
      />
      <ConfirmDialog
        open={rt.pendingUninstall !== null}
        title={t("ui.removeRuntimeTitle")}
        description={rt.pendingUninstall
          ? <RuntimeRemovalNotice t={t} backend={rt.pendingUninstall.backend} build={rt.pendingUninstall.build}
              references={runtimeReferences(store.cfg, rt.pendingUninstall.backend, rt.pendingUninstall.build)} />
          : ""}
        confirmLabel={t("ui.removeRuntime")}
        confirmDisabled={rt.pendingUninstall !== null && (rt.modelHold(rt.pendingUninstall.backend, rt.pendingUninstall.build) !== null || rt.removalBlocked(rt.pendingUninstall.backend, rt.pendingUninstall.build))}
        busy={rt.uninstallBusy}
        onConfirm={() => void rt.confirmUninstall()}
        onCancel={() => { if (!rt.uninstallBusy) rt.setPendingUninstall(null); }}
      />
    </div>
  );
}
