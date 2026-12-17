import * as api from "@/shared/api/index";
import { modelActions } from '@/shared/i18n/copy/modelActionsCopy';
import { providerCopy } from '@/shared/i18n/copy/providerCopy';
import { formatModelLabel, normalizeDisplayPath,normalizeDisplayText } from "@/shared/lib/displayPaths";
import { isServerRunning, lifecycleErrorMessage } from "@/shared/runtime/serverLifecycle";
import { cancelSessionActivity, hasPendingSessionActivityRelease, waitSessionActivityRelease } from "@/shared/state/sessionActivity";
import { formatMebibytes } from '@/shared/lib/units';
import { runSetupGapMessage } from '@/shared/runtime/runReadiness';
import Badge from "@/shared/components/display/Badge";
import ConfirmDialog from "@/shared/components/feedback/ConfirmDialog";
import { CustomSelect } from '@/shared/components/controls/CustomSelect';
import EmptyState from "@/shared/components/display/EmptyState";
import FolderPath from "@/shared/components/display/FolderPath";
import FeedbackBanner from "@/shared/components/feedback/FeedbackBanner";
import ModelBadges from '@/shared/components/model/ModelBadges';
import ModelIcon from '@/shared/components/model/ModelIcon';
import ModelName from '@/shared/components/model/ModelName';
import PanelFeedback from "@/shared/components/feedback/PanelFeedback";
import StableLabel from "@/shared/components/display/StableLabel";
import StatusBadge from "@/shared/components/display/StatusBadge";
import { projectorChangeAllowed } from "./lib/visionState";
import { formatBytes } from '@/shared/lib/units';
import TuningOptionMetadata from '@/features/tuning/components/fields/TuningOptionMetadata';
import { matchingSupportingFilesCopy } from './copy/modelLibraryCopy';
import { modelSortCopy } from './copy/modelSortCopy';
import { useModelsController,type ModelsPanelProps } from "./hooks/useModelsController";

/** `sessions` comes from a parent that already holds the detailed session
 * subscription; without it the panel subscribes itself. `children` render the
 * parent's loaded-model controls between the page heading and the library. */
/** Status readout underneath a model path; full text stays available on hover. */
function UpdateLine({ text, parts }: { text: string; parts?: string[] }) {
  if (!parts || parts.length <= 1) {
    return <p className="models-model-update-text m-0 text-xs ui-color-muted" title={text}>{text}</p>;
  }
  return (
    <div className="models-model-update-text models-model-update-text--stacked m-0 text-xs ui-color-muted" title={text}>
      {parts.map((part, index) => (
        <span key={index} className="models-model-update-part">{part}</span>
      ))}
    </div>
  );
}

export default function ModelsPanel(props: ModelsPanelProps) {
  const { store, onSelectModel, onDiscoverModels, compact = false, active = true, children } = props;
  const { t, locale, copy, cfg, models, updateCatalog, scanning, scanError, scanTruncated, modelQuery, setModelQuery, modelSort, setModelSort, modelFilterInput, providerFilter, setProviderFilter, dir, folderAction, folderError, setFolderError, setScanRequest, showVision, setShowVision, flash, notify, dismissFlash, copiedPath, pendingConfirm, setPendingConfirm, updatesCopy, sessionsReady, updateBlockedFor, modelUpdates, cancelScan, visible, onlyHiddenVision, hasModelFilters, clearModelFilters, liveModel, serverRunning, memoryLine, lifecycle, lifecycleLine, runtimeGap, modelUsage, modelInUse, selectModel, setProjector, browse, selectAndStart, copyPath, removeModel, modelSettings } = useModelsController(props);
  const sortCopy = modelSortCopy[locale];
  // Catalog names are already labels; only a model outside the catalog is resolved from its path.
  const liveCatalogName = models?.find((model) => model.path === liveModel)?.name;
  return (
    <div className={`app-page-scroll models-panel relative flex h-full min-h-0 min-w-0 flex-col${compact ? ' models-panel--compact' : ''}`} data-testid="models-scroll-region">
      <header className="app-page-header">
        <div>
          <h1 className="app-page-title">{t("section.library")}</h1>
          {compact && <p className="app-page-description">{copy.hint}</p>}
        </div>
        <div className="models-folder" aria-busy={folderAction !== 'idle'}>
          <div className="models-folder-actions min-w-0 items-center gap-2">
            <FolderPath label={t("panel.modelsDirectory")} path={dir} empty={t("panel.loading")} />
            <div className="models-folder-buttons">
              <button type="button" data-icon="folder" onClick={() => void browse()} disabled={scanning || folderAction !== 'idle'} className="app-button app-button--secondary app-button--sm shrink-0"><StableLabel value={folderAction === 'saving' ? copy.saving : folderAction === 'choosing' ? t('status.working') : t("panel.browse")} labels={[copy.saving, t('status.working'), t("panel.browse")]} /></button>
            </div>
          </div>
        </div>
      </header>

      <PanelFeedback>
        {folderError && <FeedbackBanner tone="error" onDismiss={() => setFolderError(null)}>{folderError}</FeedbackBanner>}
        {!scanning && scanError && <FeedbackBanner tone="error">{scanError}</FeedbackBanner>}
        {modelUpdates.lookupError && <FeedbackBanner tone="error" title={updatesCopy.lookupFailed} action={{ label: t('panel.retry'), onClick: modelUpdates.refresh }}>{normalizeDisplayText(modelUpdates.lookupError)}</FeedbackBanner>}
        {flash && <FeedbackBanner tone="info" onDismiss={dismissFlash}>{flash}</FeedbackBanner>}
        {scanTruncated && <FeedbackBanner tone="warning">{t("ui.modelsScanTruncated")}</FeedbackBanner>}
      </PanelFeedback>
      <span className="sr-only" role="status" aria-live="polite">{copiedPath ? t("ui.modelPathCopied") : ""}</span>

      {children}

      {!compact && serverRunning && <div className="mt-2 app-card" >
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="app-eyebrow">{isServerRunning(store.status.state) ? copy.running : store.status.state === 'starting' ? copy.starting : copy.stopping}</div>
            <TuningOptionMetadata fieldKey="raw-server:--model" />
            {liveModel && <div className="app-text-wrap text-base font-semibold ui-color-ink" title={normalizeDisplayPath(liveModel)}>{liveCatalogName !== undefined ? formatModelLabel(liveCatalogName) : <ModelName model={liveModel} />}</div>}
            {/* Memory and slot status of the running model is what this card is for, so it starts expanded. */}
            <details className="models-runtime-details mt-1" open>
            <summary>{t("section.diagnostics")}</summary>
            <div className="models-runtime-details-content">
            <div className="models-status-line" title={memoryLine}>
              {memoryLine
                ? memoryLine.split(" · ").map((part, index) => (
                    <span key={index} className="models-status-item">{part}</span>
                  ))
                : "—"}
            </div>
            <div className="models-status-line mt-1" title={lifecycleLine}>
              {lifecycle
                ? [
                    ...(lifecycleLine ? lifecycleLine.split(" · ") : []),
                    ...(lifecycle.auto_unload_due ? [t("ui.autoUnloadDue")] : []),
                  ].map((part, index) => (
                    <span key={index} className="models-status-item">{part}</span>
                  ))
                : "—"}
            </div>
            </div>
            </details>
          </div>
          <div className="models-header-actions flex min-w-0 w-full flex-wrap items-center gap-2 lg:ml-auto lg:w-auto lg:justify-end" data-testid="models-header-actions">
            {serverRunning && <button type="button" onClick={() => void (async () => { cancelSessionActivity("default"); if (hasPendingSessionActivityRelease("default")) await waitSessionActivityRelease("default"); await api.unloadModel(); })().catch((error) => notify(lifecycleErrorMessage("stop", error, locale)))} disabled={store.busy} className="app-button app-button--secondary app-button--sm">{t("ui.unloadModel")}</button>}
          </div>
        </div>
      </div>}

        {!compact && (store.status.state === "failed" || store.status.state === "crashed") && store.status.error && (
          <FeedbackBanner tone="error" title={t("ui.serverFailedTitle", { state: copy[store.status.state] })} className="mt-3 max-h-48 overflow-auto">
            <pre className="whitespace-pre-wrap break-words">{normalizeDisplayText(store.status.error)}</pre>
          </FeedbackBanner>
        )}

      <div className="models-toolbar">
        <div className="models-list-heading"><h2>{t("panel.models")}</h2>{models && <span className="models-list-count">{visible.length}</span>}</div>
        <div className="models-list-controls">
          <div className="app-search-field models-list-filter">
            <input
              ref={modelFilterInput}
              value={modelQuery}
              onChange={(event) => setModelQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && modelQuery.length > 0) {
                  event.preventDefault();
                  event.stopPropagation();
                  setModelQuery('');
                }
              }}
              placeholder={t("panel.modelFilterPlaceholder")}
              aria-label={t("panel.searchModels")}
              className="app-input"
            />
            {modelQuery && (
              <button
                type="button"
                onClick={() => { setModelQuery(''); modelFilterInput.current?.focus(); }}
                className="app-search-clear app-icon-button app-icon-button--sm"
                aria-label={sortCopy.clearSearch}
                title={sortCopy.clearSearch}
              >
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="M3 3 9 9M9 3 3 9" /></svg>
              </button>
            )}
          </div>
          <CustomSelect size="sm" ariaLabel={providerCopy[locale].engine} value={providerFilter} onChange={value => setProviderFilter(value)} options={[{ value: 'all', label: providerCopy[locale].all }, ...api.registeredProviderIds().map(provider => ({ value: provider, label: api.providerDisplayName(provider) }))]} />
          <CustomSelect
            size="sm"
            ariaLabel={sortCopy.label}
            value={modelSort}
            onChange={setModelSort}
            options={[
              { value: 'default', label: sortCopy.default },
              { value: 'loaded', label: sortCopy.loaded },
              { value: 'name', label: sortCopy.name },
              { value: 'size-desc', label: sortCopy.sizeDesc },
              { value: 'size-asc', label: sortCopy.sizeAsc },
            ]}
          />
        </div>
        <div className="models-list-actions">
          <label className="models-list-toggle"><input type="checkbox" checked={showVision} onChange={(event) => setShowVision(event.target.checked)} /> {t("panel.visionModels")}</label>
          {scanning ? <button type="button" onClick={cancelScan} className="app-button app-button--secondary app-button--sm"><StableLabel value={t("panel.cancelScan")} labels={[t("panel.retry"), t("panel.rescan")]} /></button> : <button type="button" data-icon="refresh" onClick={() => setScanRequest((current) => current + 1)} disabled={folderAction !== 'idle'} className="app-button app-button--secondary app-button--sm"><StableLabel value={scanError ? t("panel.retry") : t("panel.rescan")} labels={[t("panel.retry"), t("panel.rescan"), t("panel.cancelScan")]} /></button>}
          <button type="button" data-icon="refresh" onClick={modelUpdates.refresh} disabled={!active || !updateCatalog || scanning || modelUpdates.checking || folderAction !== 'idle'} title={updatesCopy.incremental} className="app-button app-button--secondary app-button--sm"><StableLabel value={modelUpdates.checking ? updatesCopy.checking : updatesCopy.check} labels={[updatesCopy.checking, updatesCopy.check]} /></button>
        </div>
      </div>

      <ConfirmDialog
        open={pendingConfirm !== null}
        title={pendingConfirm?.title ?? t("panel.confirmAction")}
        description={pendingConfirm?.description ?? ""}
        confirmLabel={pendingConfirm?.confirmLabel ?? t("common.confirm")}
        confirmIcon={pendingConfirm?.confirmIcon}
        onConfirm={() => pendingConfirm?.onConfirm()}
        onCancel={() => setPendingConfirm(null)}
      />

      <div className="models-model-list min-w-0" data-testid="models-list" role={visible.length > 0 ? "list" : "region"} aria-label={t("panel.ariaGgufModels")} aria-busy={scanning}>
        {scanning && (models === null || models.length === 0) && <div className="p-6 text-center text-sm ui-color-muted" role="status">{t("panel.scanning")}</div>}
        {scanning && models !== null && models.length > 0 && <span role="status" className="sr-only">{t("panel.scanning")}</span>}
        {!scanning && models === null && !scanError && <div className="p-6 text-center text-sm ui-color-faint"  role="status">{t("ui.modelsLoading")}</div>}
        {!scanning && models !== null && !scanError && visible.length === 0 && (
          models.length === 0 ? <EmptyState title={t("panel.noModels")} description={t("ui.modelsEmptyBody", { dir: dir ? normalizeDisplayPath(dir) : t("ui.modelsEmptyFolder") })}
          ><div className="app-empty-actions">
            {onDiscoverModels && <button type="button" className="app-button app-button--primary min-w-0 max-w-full" onClick={onDiscoverModels}>{modelActions(locale).find}</button>}
            <button type="button" className="app-button app-button--secondary min-w-0 max-w-full" onClick={() => void browse()} disabled={folderAction !== 'idle'}>{t("panel.chooseFolder")}</button>
          </div></EmptyState>
            : onlyHiddenVision ? <EmptyState title={t("ui.modelsVisionHidden")} description={hasModelFilters ? matchingSupportingFilesCopy[locale] : t("ui.modelsVisionHiddenBody")}
              action={{ label: t("ui.modelsShowVision"), onClick: () => { setShowVision(true); modelFilterInput.current?.focus(); } }} />
              : <EmptyState title={t("ui.modelsNoMatches")} description={t("ui.modelsNoMatchesBody")}
                action={{ label: t("ui.modelsClearFilters"), onClick: clearModelFilters }} />
        )}
        {visible.map((model) => {
          const displayName = formatModelLabel(model.name);
          const incomplete = !!model.shards?.missing.length;
          const usage = modelUsage(model);
          const inUse = modelInUse(model);
          const updating = modelUpdates.isUpdating(model.path);
          const updateBlocked = updateBlockedFor(model);
          const rowUpdateError = modelUpdates.updateErrorFor(model.path);
          const running = usage === 'running';
          const actionLabel = onSelectModel ? copy.setupAction : running ? t("ui.rowRunning") : serverRunning ? t("ui.rowRestartSwitch") : t("ui.rowStart");
          const updateStatus = modelUpdates.statuses[model.path];
          const canUpdate = !!updateStatus?.supported && !updateStatus.error && updateStatus.update_available && !!updateStatus.latest_revision;
          const projectorLabel = cfg?.mmproj === model.path ? t("ui.rowProjectorActive") : t("ui.rowUseProjector");
          const projectorText = <StableLabel value={projectorLabel} labels={[t("ui.rowProjectorActive"), t("ui.rowUseProjector")]} />;
          // The kind tag sits with the name: the action column is shared by
          // every row, so anything a supporting file adds there would push the
          // size column of the whole list aside.
          const nameBody = (
            <>
              <span className="models-model-title app-text-wrap"><ModelIcon model={model.name} />{displayName}{model.is_vision && <Badge>{t("ui.visionTag")}</Badge>}</span>
              <ModelBadges mode="compact" rows={1} model={model.name} artifact={model.artifact} {...(model.artifact?.format === 'gguf' || !model.artifact ? { localPath: model.path } : {})} />
              {model.shards && <span className={`block app-text-wrap text-xs ${incomplete ? "ui-color-danger" : "ui-color-muted"}`}>{incomplete ? t("ui.modelShardsMissing", { count: model.shards.missing.length, total: model.shards.total }) : t("ui.modelShards", { count: model.shards.total })}</span>}
            </>
          );
          return (
            <div
              key={model.path}
              role="listitem"
              className={`models-model-row app-list-row min-w-0${running ? ' is-loaded' : ''}`}

            >
              {/* The workspace row names the model as a plain label: its
                  "Model settings" button is the single entry to the settings
                  dialog, so clicking the name never opens it. */}
              {onSelectModel ? (
                <div
                  className="models-model-name app-list-row__action flex-col items-start"
                  title={normalizeDisplayPath(model.path)}
                >
                  {nameBody}
                </div>
              ) : (
                <button
                  type="button"
                  aria-label={t("ui.selectModelNamed", { name: displayName })}
                  title={normalizeDisplayPath(model.path)}
                  disabled={incomplete || updating}
                  onClick={() => void selectModel(model)}
                  className="models-model-name app-list-row__action flex-col items-start"
                >
                  {nameBody}
                </button>
              )}
              <span className="models-model-size" >{model.artifact?.format === 'unknown' ? '—' : formatMebibytes(model.size_mb)}</span>
              <div className="models-model-actions">
                {running && <StatusBadge label={copy.running} tone="success" />}
                {/* A supporting file is never a primary model, so its settings
                    action is the projector choice. The editor restarts a loaded
                    model on apply, so the button does not wait for an unload. */}
                {onSelectModel && (model.is_vision
                  ? <button type="button" onClick={() => void selectModel(model)} disabled={incomplete || updating} aria-label={`${projectorLabel}: ${displayName}`} className="app-button app-button--secondary app-button--sm">{projectorText}</button>
                  : <button type="button" data-icon="settings" onClick={() => void selectModel(model)} disabled={incomplete || updating} aria-label={`${modelActions(locale).settings}: ${displayName}`} className="app-button app-button--secondary app-button--sm">{modelActions(locale).settings}</button>)}
                {!onSelectModel && model.is_vision && <button type="button" onClick={() => { if (cfg?.mmproj !== model.path) void setProjector(model); }} disabled={updating || incomplete || cfg?.mmproj === model.path || store.busy || !projectorChangeAllowed(store.status.state)} title={!projectorChangeAllowed(store.status.state) ? t("ui.stopBeforeProjector") : undefined} aria-label={`${projectorLabel}: ${displayName}`} className="app-button app-button--secondary app-button--sm shrink-0">{projectorText}</button>}
                {!onSelectModel && <button type="button" onClick={() => { if (!usage) void selectAndStart(model); }} disabled={updating || incomplete || !!usage || store.busy || (!modelSettings && runtimeGap)} title={!modelSettings && runtimeGap ? runSetupGapMessage('runtime', locale) : undefined} aria-label={`${actionLabel}: ${displayName}`} className="app-button app-button--primary app-button--sm shrink-0"><StableLabel value={actionLabel} labels={[t("ui.rowRunning"), t("ui.rowRestartSwitch"), t("ui.rowStart")]} /></button>}
              </div>
              <div className="models-model-path">
                <code>{normalizeDisplayPath(model.path)}</code>
                {rowUpdateError && (
                  <FeedbackBanner
                    tone="error"
                    className="relative z-[2]"
                    title={updatesCopy.updateFailed}
                    onDismiss={() => modelUpdates.dismissUpdateError(model.path)}
                    action={canUpdate && !updateBlocked && !incomplete ? { label: t('panel.retry'), onClick: () => void modelUpdates.update(model.path) } : undefined}
                  >
                    {normalizeDisplayText(rowUpdateError)}
                  </FeedbackBanner>
                )}
                {updateStatus?.supported && updateStatus.error ? <FeedbackBanner tone="error" className="relative z-[2]" title={updatesCopy.lookupFailed} action={{ label: t('panel.retry'), onClick: modelUpdates.refresh }}>{normalizeDisplayText(updateStatus.error)}</FeedbackBanner>
                  : updateStatus?.supported ? (
                    updateStatus.update_available ? (
                      <UpdateLine
                        text={`${updatesCopy.available} · ${updatesCopy.download}: ${formatBytes(updateStatus.download_bytes)} · ${updatesCopy.reuse}: ${formatBytes(updateStatus.reused_bytes)}`}
                        parts={[
                          updatesCopy.available,
                          `${updatesCopy.download}: ${formatBytes(updateStatus.download_bytes)}`,
                          `${updatesCopy.reuse}: ${formatBytes(updateStatus.reused_bytes)}`,
                        ]}
                      />
                    ) : (
                      <UpdateLine text={updatesCopy.current} />
                    )
                  )
                    : updateStatus ? <UpdateLine text={`${updatesCopy.unsupported}${updateStatus.error ? `: ${normalizeDisplayText(updateStatus.error)}` : ''}`} />
                      // Every checked path receives a status line; hold its place
                      // during the network lookup so rows do not grow afterwards.
                      : modelUpdates.checking && updateCatalog?.paths.includes(model.path) ? <UpdateLine text={updatesCopy.checking} /> : null}
              </div>
              <div className="models-file-actions">
                {canUpdate && <button type="button" data-icon="refresh" onClick={() => void modelUpdates.update(model.path)} disabled={updateBlocked || incomplete} title={!sessionsReady ? updatesCopy.sessionsPending : inUse ? updatesCopy.stopFirst : updating ? updatesCopy.updating : updatesCopy.incremental} aria-label={`${updatesCopy.update}: ${displayName}`} className="app-button app-button--secondary app-button--sm shrink-0">{updatesCopy.update}</button>}
                {updating && <span role="status" className="text-xs ui-color-muted">{updatesCopy.updating}</span>}
                  <button type="button" data-icon="copy" onClick={() => void copyPath(model.path)} aria-label={`${copiedPath === model.path ? t("panel.copied") : t("panel.copyPath")}: ${displayName}`} className="app-button app-button--ghost app-button--sm"><StableLabel value={copiedPath === model.path ? t("panel.copied") : t("panel.copyPath")} labels={[t("panel.copied"), t("panel.copyPath")]} /></button>
                  <button type="button" data-icon="delete" onClick={() => void removeModel(model)} disabled={updating || !!inUse || store.busy} title={updating ? updatesCopy.updatingDelete : inUse ? t("ui.stopBeforeDelete") : undefined} aria-label={`${t("panel.delete")}: ${displayName}`} className="app-button app-button--ghost app-button--danger app-button--sm">{t("panel.delete")}</button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
