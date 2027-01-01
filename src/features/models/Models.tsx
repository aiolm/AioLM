import { useEffect } from 'react';
import * as api from "@/shared/api/index";
import { modelActions } from '@/shared/i18n/copy/modelActionsCopy';
import { formatModelLabel, normalizeDisplayPath,normalizeDisplayText } from "@/shared/lib/displayPaths";
import { isServerRunning, lifecycleErrorMessage } from "@/shared/runtime/serverLifecycle";
import { cancelSessionActivity, hasPendingSessionActivityRelease, waitSessionActivityRelease } from "@/shared/state/sessionActivity";
import { formatBytes, formatMebibytes } from '@/shared/lib/units';
import { runSetupGapMessage } from '@/shared/runtime/runReadiness';
import ConfirmDialog from "@/shared/components/feedback/ConfirmDialog";
import { CustomSelect } from '@/shared/components/controls/CustomSelect';
import type { RowMenuItem } from '@/shared/components/controls/RowMenu';
import EmptyState from "@/shared/components/display/EmptyState";
import FolderPath from "@/shared/components/display/FolderPath";
import FeedbackBanner from "@/shared/components/feedback/FeedbackBanner";
import Icon from '@/shared/components/display/Icon';
import ModelName from '@/shared/components/model/ModelName';
import PageFrame, { usePageFrame } from '@/shared/components/navigation/PageFrame';
import PanelFeedback from "@/shared/components/feedback/PanelFeedback";
import StableLabel from "@/shared/components/display/StableLabel";
import { projectorChangeAllowed } from "./lib/visionState";
import TuningOptionMetadata from '@/features/tuning/components/fields/TuningOptionMetadata';
import ModelRow from './components/ModelRow';
import { matchingSupportingFilesCopy, modelLibraryCopy } from './copy/modelLibraryCopy';
import { modelSortCopy } from './copy/modelSortCopy';
import { useModelsController,type ModelsPanelProps } from "./hooks/useModelsController";

/** `sessions` comes from a parent that already holds the detailed session
 * subscription; without it the panel subscribes itself. */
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
  const { store, onSelectModel, onDiscoverModels, compact = false, active = true } = props;
  const { t, locale, copy, cfg, models, updateCatalog, scanning, scanError, scanTruncated, modelQuery, setModelQuery, modelSort, setModelSort, modelFilterInput, dir, folderAction, folderError, setFolderError, setScanRequest, showVision, setShowVision, flash, notify, dismissFlash, copiedPath, pendingConfirm, setPendingConfirm, updatesCopy, sessionsReady, updateBlockedFor, modelUpdates, cancelScan, visible, onlyHiddenVision, hasModelFilters, clearModelFilters, liveModel, serverRunning, memoryLine, lifecycle, lifecycleLine, runtimeGap, modelUsage, modelInUse, selectModel, setProjector, browse, selectAndStart, copyPath, removeModel, modelSettings } = useModelsController(props);
  const sortCopy = modelSortCopy[locale];
  const libraryCopy = modelLibraryCopy[locale];
  const frame = usePageFrame();
  const { onModelCount } = props;
  const runnable = models?.filter(model => !model.is_vision).length;
  useEffect(() => { if (runnable !== undefined) onModelCount?.(runnable); }, [runnable, onModelCount]);
  const totalMebibytes = (models ?? []).reduce((sum, model) => sum + (model.size_mb || 0), 0);
  // Catalog names are already labels; only a model outside the catalog is resolved from its path.
  const liveCatalogName = models?.find((model) => model.path === liveModel)?.name;
  const total = models && models.length > 0 && <span className="app-page-note">{libraryCopy.total.replace('{count}', String(models.length)).replace('{size}', formatMebibytes(totalMebibytes))}</span>;
  const folder = <footer className="models-folder" aria-busy={folderAction !== 'idle'}>
    <FolderPath label={libraryCopy.folder} path={dir} empty={t("panel.loading")} />
    {frame.wide && total}
    <label className="models-list-toggle"><input type="checkbox" checked={showVision} onChange={(event) => setShowVision(event.target.checked)} /> {t("panel.visionModels")}</label>
    <button type="button" onClick={() => void browse()} disabled={scanning || folderAction !== 'idle'} className="app-button app-button--secondary app-button--sm" data-icon="folder"><StableLabel value={folderAction === 'saving' ? copy.saving : folderAction === 'choosing' ? t('status.working') : libraryCopy.changeFolder} labels={[copy.saving, t('status.working'), libraryCopy.changeFolder]} /></button>
  </footer>;
  return (
    <PageFrame
      frame={frame}
      className={`models-panel relative flex h-full min-h-0 min-w-0 flex-col${compact ? ' models-panel--compact' : ''}`}
      data-testid="models-scroll-region"
      title={t("section.library")}
      actions={<>
        {!frame.wide && total}
        <button type="button" onClick={modelUpdates.refresh} disabled={!active || !updateCatalog || scanning || modelUpdates.checking || folderAction !== 'idle'} title={updatesCopy.incremental} className="app-button app-button--ghost app-button--sm" data-icon="refresh"><StableLabel value={modelUpdates.checking ? updatesCopy.checking : updatesCopy.check} labels={[updatesCopy.checking, updatesCopy.check]} /></button>
      </>}
      side={frame.wide && folder}
    >
      <PanelFeedback>
        {folderError && <FeedbackBanner tone="error" onDismiss={() => setFolderError(null)}>{folderError}</FeedbackBanner>}
        {!scanning && scanError && <FeedbackBanner tone="error">{scanError}</FeedbackBanner>}
        {modelUpdates.lookupError && <FeedbackBanner tone="error" title={updatesCopy.lookupFailed} action={{ label: t('panel.retry'), onClick: modelUpdates.refresh }}>{normalizeDisplayText(modelUpdates.lookupError)}</FeedbackBanner>}
        {flash && <FeedbackBanner tone="error" onDismiss={dismissFlash}>{flash}</FeedbackBanner>}
        {scanTruncated && <FeedbackBanner tone="warning">{t("ui.modelsScanTruncated")}</FeedbackBanner>}
      </PanelFeedback>
      <span className="sr-only" role="status" aria-live="polite">{copiedPath ? t("ui.modelPathCopied") : ""}</span>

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
            {serverRunning && <button type="button" onClick={() => void (async () => { cancelSessionActivity("default"); if (hasPendingSessionActivityRelease("default")) await waitSessionActivityRelease("default"); await api.unloadModel(); })().catch((error) => notify(lifecycleErrorMessage("stop", error, locale)))} disabled={store.busy} className="app-button app-button--secondary app-button--sm" data-icon="eject">{t("ui.unloadModel")}</button>}
          </div>
        </div>
      </div>}

        {!compact && (store.status.state === "failed" || store.status.state === "crashed") && store.status.error && (
          <FeedbackBanner tone="error" title={t("ui.serverFailedTitle", { state: copy[store.status.state] })} className="mt-3 max-h-48 overflow-auto">
            <pre className="whitespace-pre-wrap break-words">{normalizeDisplayText(store.status.error)}</pre>
          </FeedbackBanner>
        )}

      <div className="app-search-bar models-toolbar">
          <div className="app-search-field models-list-filter">
            <Icon name="search" />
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
                <Icon name="close" size={16} />
              </button>
            )}
          </div>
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
          {scanning
            ? <button type="button" onClick={cancelScan} className="app-button app-button--secondary app-button--sm" data-icon="stop">{t("panel.cancelScan")}</button>
            : <button type="button" onClick={() => setScanRequest((current) => current + 1)} disabled={folderAction !== 'idle'} aria-label={scanError ? t("panel.retry") : t("panel.rescan")} title={scanError ? t("panel.retry") : t("panel.rescan")} className="app-icon-button app-icon-button--sm"><Icon name="refresh" /></button>}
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

      {visible.length > 0 && <div className="models-model-row models-model-head" aria-hidden="true">
        <span className="models-model-name">{libraryCopy.name}</span>
        <span className="models-model-facts">
          <span>{libraryCopy.quantization}</span><span className="models-model-fact--end">{libraryCopy.context}</span><span className="models-model-fact--end">{libraryCopy.size}</span>
        </span>
      </div>}
      <div className="models-model-list min-w-0" data-testid="models-list" role={visible.length > 0 ? "list" : "region"} aria-label={t("panel.ariaGgufModels")} aria-busy={scanning}>
        {scanning && (models === null || models.length === 0) && <div className="p-6 text-center text-sm ui-color-muted" role="status">{t("panel.scanning")}</div>}
        {scanning && models !== null && models.length > 0 && <span role="status" className="sr-only">{t("panel.scanning")}</span>}
        {!scanning && models === null && !scanError && <div className="p-6 text-center text-sm ui-color-faint"  role="status">{t("ui.modelsLoading")}</div>}
        {!scanning && models !== null && !scanError && visible.length === 0 && (
          models.length === 0 ? <EmptyState title={t("panel.noModels")} description={t("ui.modelsEmptyBody", { dir: dir ? normalizeDisplayPath(dir) : t("ui.modelsEmptyFolder") })}
          ><div className="app-empty-actions">
            {onDiscoverModels && <button type="button" className="app-button app-button--primary min-w-0 max-w-full" onClick={onDiscoverModels}>{modelActions(locale).find}</button>}
            <button type="button" className="app-button app-button--secondary min-w-0 max-w-full" data-icon="folder" onClick={() => void browse()} disabled={folderAction !== 'idle'}>{t("panel.chooseFolder")}</button>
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
          const settingsLabel = modelActions(locale).settings;
          const downloadSize = canUpdate && typeof updateStatus.download_bytes === 'number' ? formatBytes(updateStatus.download_bytes) : undefined;
          const menu: RowMenuItem[] = [
            // A loaded model offers no load button, so its settings open from here.
            ...(onSelectModel && usage && !model.is_vision ? [{ id: 'settings', icon: <Icon name="tool" size={16} />, label: settingsLabel, onSelect: () => void selectModel(model), disabled: incomplete || updating }] : []),
            ...(canUpdate ? [{
              id: 'update', icon: <Icon name="download" size={16} />, label: updatesCopy.update, onSelect: () => void modelUpdates.update(model.path), disabled: updateBlocked || incomplete,
              hint: !sessionsReady ? updatesCopy.sessionsPending : inUse ? updatesCopy.stopFirst : updating ? updatesCopy.updating : updatesCopy.incremental,
              ...(downloadSize ? { detail: downloadSize } : {}),
            }] : []),
            { id: 'copy', icon: <Icon name="copy" size={16} />, label: t("panel.copyPath"), onSelect: () => void copyPath(model.path) },
            { id: 'delete', icon: <Icon name="trash" size={16} />, label: t("panel.delete"), danger: true, onSelect: () => void removeModel(model), disabled: updating || !!inUse,
              ...(updating ? { hint: updatesCopy.updatingDelete } : inUse ? { hint: t("ui.stopBeforeDelete") } : {}) },
          ];
          // A supporting file is never a primary model, so its action is the projector choice.
          const action = updating
            ? <span role="status" className="models-model-state">{updatesCopy.updating}</span>
            : onSelectModel
              ? model.is_vision
                ? <button type="button" onClick={() => void selectModel(model)} disabled={incomplete} aria-label={`${projectorLabel}: ${displayName}`} className="app-button app-button--ghost app-button--sm">{projectorLabel}</button>
                : usage
                  ? <span className="models-model-state">{running ? libraryCopy.loaded : libraryCopy.busy}</span>
                  : <button type="button" onClick={() => void selectModel(model)} disabled={incomplete} aria-label={`${libraryCopy.load}: ${displayName}`} className="app-button app-button--ghost app-button--sm models-model-load"><Icon name="play" size={16} />{libraryCopy.load}</button>
              : <>
                {running && <span className="models-model-state">{libraryCopy.loaded}</span>}
                {model.is_vision && <button type="button" onClick={() => { if (cfg?.mmproj !== model.path) void setProjector(model); }} disabled={incomplete || cfg?.mmproj === model.path || store.busy || !projectorChangeAllowed(store.status.state)} title={!projectorChangeAllowed(store.status.state) ? t("ui.stopBeforeProjector") : undefined} aria-label={`${projectorLabel}: ${displayName}`} className="app-button app-button--secondary app-button--sm shrink-0">{projectorLabel}</button>}
                <button type="button" onClick={() => { if (!usage) void selectAndStart(model); }} disabled={incomplete || !!usage || store.busy || (!modelSettings && runtimeGap)} title={!modelSettings && runtimeGap ? runSetupGapMessage('runtime', locale) : undefined} aria-label={`${actionLabel}: ${displayName}`} className="app-button app-button--primary app-button--sm shrink-0">{actionLabel}</button>
              </>;
          const updateLine = updateStatus?.supported
            ? updateStatus.error ? null : updateStatus.update_available
              ? <UpdateLine
                text={`${updatesCopy.available} · ${updatesCopy.download}: ${formatBytes(updateStatus.download_bytes)} · ${updatesCopy.reuse}: ${formatBytes(updateStatus.reused_bytes)}`}
                parts={[updatesCopy.available, `${updatesCopy.download}: ${formatBytes(updateStatus.download_bytes)}`, `${updatesCopy.reuse}: ${formatBytes(updateStatus.reused_bytes)}`]}
              />
              : <UpdateLine text={updatesCopy.current} />
            : updateStatus ? <UpdateLine text={`${updatesCopy.unsupported}${updateStatus.error ? `: ${normalizeDisplayText(updateStatus.error)}` : ''}`} />
              : modelUpdates.checking && updateCatalog?.paths.includes(model.path) ? <UpdateLine text={updatesCopy.checking} /> : null;
          const notices = <>
            {rowUpdateError && <FeedbackBanner
              tone="error"
              title={updatesCopy.updateFailed}
              onDismiss={() => modelUpdates.dismissUpdateError(model.path)}
              action={canUpdate && !updateBlocked && !incomplete ? { label: t('panel.retry'), onClick: () => void modelUpdates.update(model.path) } : undefined}
            >
              {normalizeDisplayText(rowUpdateError)}
            </FeedbackBanner>}
            {updateStatus?.supported && updateStatus.error && <FeedbackBanner tone="error" title={updatesCopy.lookupFailed} action={{ label: t('panel.retry'), onClick: modelUpdates.refresh }}>{normalizeDisplayText(updateStatus.error)}</FeedbackBanner>}
          </>;
          return <ModelRow
            key={model.path}
            model={model}
            loaded={running}
            onPick={onSelectModel ? undefined : () => void selectModel(model)}
            pickDisabled={incomplete || updating}
            pickLabel={t("ui.selectModelNamed", { name: displayName })}
            action={action}
            menu={menu}
            updateAvailable={canUpdate && !updating}
            copied={copiedPath === model.path}
            updateLine={updateLine}
            notices={notices}
          />;
        })}
      </div>

      {!frame.wide && folder}
    </PageFrame>
  );
}
