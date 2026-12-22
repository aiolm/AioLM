import { useId } from 'react';
import ModelBadges from '@/shared/components/model/ModelBadges';
import StableLabel from '@/shared/components/display/StableLabel';
import FeedbackBanner from '@/shared/components/feedback/FeedbackBanner';
import Badge from '@/shared/components/display/Badge';
import ModelIcon from '@/shared/components/model/ModelIcon';
import { providerCopy } from '@/shared/i18n/copy/providerCopy';
import { formatModelLabel } from '@/shared/lib/displayPaths';
import { discoverRecoveryCopy } from '../copy/discoverRecoveryCopy';
import { InlineActiveTransfer, InlinePausedTransfer } from './DiscoverTransfers';
import { DiscoverGgufList, DiscoverSafetensorsList } from './DiscoverFileLists';
import { DeviceMemoryDetails } from './DeviceMemoryDetails';
import {
  groupHfFiles,
  groupSafetensorsFiles,
  isHfAuthError,
  quantLabel,
  validateHfRepoId,
} from '../lib/discoverUtils';
import type { useDiscoverController } from '../hooks/useDiscoverController';

type DiscoverController = ReturnType<typeof useDiscoverController>;

export function DiscoverDetailPane({ controller }: { controller: DiscoverController }) {
  const {
    t,
    locale,
    tokenCopy,
    modelCopy,
    modelsDir,
    selected,
    loadingFiles,
    activeDownloads,
    cancel,
    pending,
    resumingIds,
    discardingIds,
    resumePending,
    requestDiscard,
    currentDownloadedChoices,
    configureDownloaded,
    inspect,
    fileFormats,
    checkingInstalled,
    installedUnknown,
    files,
    includeCompanions,
    setIncludeCompanions,
    snapshotCandidate,
    downloadSnapshot,
    wholeSnapshots,
    installedSnapshot,
    checkingSnapshots,
    currentInspectionError,
    noInAppDownload,
    safetensorsFiles,
    repoSnapshots,
    openModelCard,
    fileFilter,
    setFileFilter,
    hfTokenConfigured,
    openHfTokenDialog,
  } = controller;

  const fileFilterId = useId();
  const normalizedFileFilter = fileFilter.trim().toLowerCase();
  const currentRepoSnapshots = currentDownloadedChoices.filter((choice) => choice.selected_file);
  const safetensorsGroups = safetensorsFiles
    ? groupSafetensorsFiles(safetensorsFiles, [...repoSnapshots, ...currentRepoSnapshots])
    : [];
  const filteredSafetensorsGroups = normalizedFileFilter
    ? safetensorsGroups.filter((group) =>
        `${group.displayPath} ${group.files.map((part) => part.path).join(' ')}`
          .toLowerCase()
          .includes(normalizedFileFilter),
      )
    : safetensorsGroups;
  const ggufGroups = files ? groupHfFiles(files) : [];
  const filteredGgufGroups = normalizedFileFilter
    ? ggufGroups.filter((group) =>
        `${group.displayPath} ${quantLabel(group.file.path)} ${group.files.map((part) => part.path).join(' ')}`
          .toLowerCase()
          .includes(normalizedFileFilter),
      )
    : ggufGroups;
  const totalFileGroups = safetensorsGroups.length + ggufGroups.length;
  const filteredTotalFileGroups = filteredSafetensorsGroups.length + filteredGgufGroups.length;

  const wholeCompletedChoice = currentDownloadedChoices.find(
    (choice) => !choice.selected_file && !choice.filePath,
  );
  const activeWholeSnapshotTask = selected
    ? activeDownloads.find(
        (task) =>
          task.repoId === selected.id &&
          task.downloadKind === 'snapshot' &&
          !task.filePath &&
          (!task.modelsDir || task.modelsDir === modelsDir),
      )
    : undefined;
  const pausedWholeSnapshot = selected
    ? pending.find(
        (entry) =>
          entry.repo_id === selected.id &&
          entry.snapshot &&
          !entry.file_path &&
          entry.models_dir === modelsDir,
      )
    : undefined;
  const readyWholePath = installedSnapshot?.path ?? wholeCompletedChoice?.path;

  return (
    <div
      className="discover-detail relative min-h-0 overflow-auto app-card app-card--flush"
      role="region"
      tabIndex={0}
      aria-label={t("panel.ariaRepositoryFiles")}
    >
      {!selected && (
        <div className="flex h-full min-h-48 items-center justify-center p-6 text-center text-xs leading-relaxed ui-color-faint">
          {providerCopy[locale].discoverSelect}
        </div>
      )}
      {selected && (
        <>
          <div className="discover-repository border-b px-4 py-3 ui-border-color-border ui-background-surface-muted">
            <div className="flex min-w-0 items-center gap-2">
              <ModelIcon model={selected.id} />
              <span className="min-w-0 app-text-wrap text-sm font-semibold ui-color-ink">{selected.id}</span>
            </div>
            <ModelBadges
              mode="detail"
              model={selected.id}
              repository={selected.id}
              tags={[...selected.tags, ...(selected.pipeline_tag ? [selected.pipeline_tag] : [])]}
            />
            {validateHfRepoId(selected.id) && (
              <a
                className="mt-2 inline-flex items-center gap-1 text-xs font-medium underline underline-offset-4 ui-color-accent"
                href={`https://huggingface.co/${selected.id}`}
                target="_blank"
                rel="noopener noreferrer"
                onClick={openModelCard}
              >
                {t("ui.discoverModelCard")}
                <span aria-hidden="true">↗</span>
              </a>
            )}
            {(fileFormats.length > 0 || checkingInstalled) && (
              <div className="discover-detail-meta">
                {fileFormats.length > 0 && (
                  <div className="discover-detail-formats">
                    <span className="discover-detail-formats__label">{providerCopy[locale].formats}</span>
                    {fileFormats.map((format, index) => (
                      <span key={index} className="discover-detail-format">{format}</span>
                    ))}
                  </div>
                )}
                {checkingInstalled && <div role="status" className="discover-detail-status">{t("ui.discoverInstalledChecking")}</div>}
              </div>
            )}
            {installedUnknown && (
              <div className="mt-1 text-xs ui-color-warning" role="status">
                {t("ui.discoverInstalledUnknown")}
              </div>
            )}
          </div>

          {(totalFileGroups > 0 || snapshotCandidate) && <DeviceMemoryDetails />}

          {files?.some((file) => file.companions_available) && (
            <div className="border-b ui-border-color-border px-4 py-3 text-xs ui-color-muted">
              <p>{providerCopy[locale].ggufPrerequisites}</p>
              <label className="mt-2 flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={includeCompanions}
                  onChange={(event) => setIncludeCompanions(event.target.checked)}
                />
                {providerCopy[locale].ggufCompanions}
              </label>
            </div>
          )}

          {snapshotCandidate && (
            <div className="border-b px-4 py-3 ui-border-color-border">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="app-button app-button--primary"
                  disabled={!!activeWholeSnapshotTask || !!pausedWholeSnapshot || checkingSnapshots}
                  onClick={() => void downloadSnapshot()}
                >
                  <StableLabel
                    value={
                      activeWholeSnapshotTask
                        ? t("extra.downloading")
                        : wholeSnapshots.some((artifact) => artifact.incomplete)
                          ? modelCopy.retry
                          : providerCopy[locale].snapshot
                    }
                    labels={[providerCopy[locale].snapshot, modelCopy.retry, t("extra.downloading")]}
                  />
                </button>
                {readyWholePath && <Badge tone="neutral">{t('ui.discoverInstalled')}</Badge>}
                {readyWholePath && (
                  <button
                    type="button"
                    className="app-button app-button--ghost"
                    onClick={() => configureDownloaded({ path: readyWholePath, projector: false })}
                  >
                    {modelCopy.configure}
                  </button>
                )}
              </div>
              {activeWholeSnapshotTask && (
                <InlineActiveTransfer
                  task={activeWholeSnapshotTask}
                  onCancel={(taskId) => void cancel(taskId)}
                  t={t}
                />
              )}
              {!activeWholeSnapshotTask && pausedWholeSnapshot && (
                <InlinePausedTransfer
                  entry={pausedWholeSnapshot}
                  label={formatModelLabel(pausedWholeSnapshot.label || selected.id)}
                  busy={resumingIds.has(pausedWholeSnapshot.id) || discardingIds.has(pausedWholeSnapshot.id)}
                  onResume={(entry) => void resumePending(entry)}
                  onDiscard={requestDiscard}
                  t={t}
                />
              )}
              {wholeSnapshots.some((artifact) => artifact.incomplete || artifact.missing.length > 0) && (
                <p role="status" className="mt-2 text-xs ui-color-warning">
                  {providerCopy[locale].files}
                </p>
              )}
            </div>
          )}

          {selected.gated && !hfTokenConfigured && (
            <FeedbackBanner
              tone="warning"
              className="mx-4 my-3"
              title={tokenCopy.gatedTitle}
              action={{
                label: tokenCopy.gatedConfigure,
                onClick: openHfTokenDialog,
              }}
            >
              {tokenCopy.gatedBody}
            </FeedbackBanner>
          )}
          {loadingFiles && (
            <div className="p-6 text-center text-sm ui-color-muted" role="status">
              {t("extra.readingFiles")}
            </div>
          )}
          {!loadingFiles && currentInspectionError && (
            <FeedbackBanner
              tone="error"
              className="mx-4 my-3"
              title={discoverRecoveryCopy[locale]}
              action={{ label: t("panel.retry"), onClick: () => void inspect(selected) }}
            >
              {isHfAuthError(currentInspectionError.message) && !(selected.gated && !hfTokenConfigured) ? (
                <>
                  <p>{currentInspectionError.message}</p>
                  <div className="mt-2">
                    <button
                      type="button"
                      className="app-button app-button--secondary app-button--sm"
                      onClick={openHfTokenDialog}
                    >
                      {tokenCopy.gatedConfigure}
                    </button>
                  </div>
                </>
              ) : (
                currentInspectionError.message
              )}
            </FeedbackBanner>
          )}
          {!loadingFiles && noInAppDownload && (
            <div className="p-6 text-center text-xs ui-color-faint" role="status">
              {providerCopy[locale].noInAppDownload}
            </div>
          )}
          {!loadingFiles && totalFileGroups > 1 && (
            <div className="discover-file-filter px-4 pt-3">
              <label className="sr-only" htmlFor={fileFilterId}>
                {tokenCopy.filterFiles}
              </label>
              <div className="app-search-field">
                <input
                  id={fileFilterId}
                  type="search"
                  value={fileFilter}
                  onChange={(event) => setFileFilter(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape' && fileFilter.length > 0) {
                      event.preventDefault();
                      event.stopPropagation();
                      setFileFilter('');
                    }
                  }}
                  placeholder={tokenCopy.filterFilesPlaceholder}
                  aria-label={tokenCopy.filterFiles}
                  className="app-input"
                />
                {fileFilter && (
                  <button
                    type="button"
                    onClick={() => setFileFilter('')}
                    className="app-search-clear app-icon-button app-icon-button--sm"
                    aria-label={tokenCopy.clearFilter}
                    title={tokenCopy.clearFilter}
                  >
                    <svg
                      width="12"
                      height="12"
                      viewBox="0 0 12 12"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                      aria-hidden="true"
                    >
                      <path d="M3 3 9 9M9 3 3 9" />
                    </svg>
                  </button>
                )}
              </div>
            </div>
          )}
          {!loadingFiles && normalizedFileFilter && totalFileGroups > 0 && filteredTotalFileGroups === 0 && (
            <div className="p-4 text-center text-xs ui-color-faint">
              <p>{tokenCopy.noMatchingFiles}</p>
              <button
                type="button"
                onClick={() => setFileFilter('')}
                className="app-button app-button--secondary app-button--sm mt-2"
              >
                {tokenCopy.clearFilter}
              </button>
            </div>
          )}

          {!loadingFiles && filteredSafetensorsGroups.length > 0 && (
            <DiscoverSafetensorsList
              controller={controller}
              selectedId={selected.id}
              groups={filteredSafetensorsGroups}
            />
          )}

          {!loadingFiles && filteredGgufGroups.length > 0 && (
            <DiscoverGgufList
              controller={controller}
              selectedId={selected.id}
              groups={filteredGgufGroups}
              hasTopDivider={filteredSafetensorsGroups.length > 0}
            />
          )}
        </>
      )}
    </div>
  );
}
