import { useId } from 'react';
import ModelBadges from '../../shared/ui/ModelBadges';
import StableLabel from '../../shared/ui/StableLabel';
import FeedbackBanner from '../../shared/ui/FeedbackBanner';
import Badge from '../../shared/ui/Badge';
import ModelIcon from '../../shared/ui/ModelIcon';
import { providerCopy } from '../../shared/i18n/providerCopy';
import { formatModelLabel, normalizeDisplayPath } from '../../shared/lib/displayPaths';
import { discoverRecoveryCopy } from './discoverRecoveryCopy';
import { InlineActiveTransfer, InlinePausedTransfer } from './DiscoverTransfers';
import {
  formatBytes,
  groupHfFiles,
  groupSafetensorsFiles,
  isHfAuthError,
  quantLabel,
  selectedBundleContains,
  shardTotal,
  validateHfRepoId,
} from './discoverUtils';
import type { useDiscoverController } from './useDiscoverController';

type DiscoverController = ReturnType<typeof useDiscoverController>;

export function DiscoverDetailPane({ controller }: { controller: DiscoverController }) {
  const {
    store,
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
    installed,
    download,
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
              <div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs ui-color-faint">
                {fileFormats.length > 0 && (
                  <span>
                    {providerCopy[locale].formats} · {fileFormats.join(' · ')}
                  </span>
                )}
                {checkingInstalled && <span role="status">{t("ui.discoverInstalledChecking")}</span>}
              </div>
            )}
            {installedUnknown && (
              <div className="mt-1 text-xs ui-color-warning" role="status">
                {t("ui.discoverInstalledUnknown")}
              </div>
            )}
          </div>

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
                  disabled={!!activeWholeSnapshotTask || !!pausedWholeSnapshot || store.busy || checkingSnapshots}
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
                  serverBlocked={store.busy}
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
            <>
              <p className="px-4 py-2 text-xs ui-color-muted">{providerCopy[locale].safetensorsBundle}</p>
              <div role="list" className="space-y-1.5 px-4 py-3">
                {filteredSafetensorsGroups.map((group) => {
                  const path = group.file.path;
                  const matchingSnapshots = repoSnapshots.filter((artifact) => selectedBundleContains(artifact, path));
                  const present = matchingSnapshots.find(
                    (artifact) => !artifact.incomplete && artifact.missing.length === 0,
                  );
                  const completed =
                    currentDownloadedChoices.find((choice) => selectedBundleContains(choice, path)) ?? null;
                  const readyPath = present?.path ?? completed?.path;
                  const incomplete = matchingSnapshots.some(
                    (artifact) => artifact.incomplete || artifact.missing.length > 0,
                  );
                  const activeItemTask = activeDownloads.find(
                    (task) =>
                      task.repoId === selected.id &&
                      task.downloadKind === 'snapshot' &&
                      task.filePath === path &&
                      (!task.modelsDir || task.modelsDir === modelsDir),
                  );
                  const pausedEntry = !activeItemTask
                    ? pending.find(
                        (entry) =>
                          entry.repo_id === selected.id &&
                          entry.snapshot &&
                          entry.file_path === path &&
                          entry.models_dir === modelsDir,
                      )
                    : undefined;
                  const displayPath = normalizeDisplayPath(group.displayPath);
                  const action = readyPath
                    ? t('ui.discoverInstalled')
                    : activeItemTask
                      ? t('extra.downloading')
                      : incomplete
                        ? modelCopy.retry
                        : t('extra.download');
                  return (
                    <div key={path} role="listitem" className="app-list-row discover-file-row">
                      <div className="discover-file-row__main">
                        <div className="min-w-0 flex-[1_1_12rem]">
                          <div className="app-text-wrap text-sm font-medium ui-color-ink" title={displayPath}>
                            {displayPath}
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs tabular-nums ui-color-faint">
                            <span>{formatBytes(group.sizeBytes)}</span>
                            <span>Safetensors</span>
                            {group.shardCount > 1 && <Badge>{t('ui.modelShards', { count: group.shardCount })}</Badge>}
                            {group.missingParts > 0 && (
                              <Badge tone="warning">
                                {t('ui.modelShardsMissing', {
                                  count: group.missingParts,
                                  total: group.shardCount,
                                })}
                              </Badge>
                            )}
                            {group.files.some((part) => part.oid) && <span>{t('ui.checksumMetadata')}</span>}
                          </div>
                        </div>
                        <div className="ms-auto flex max-w-full flex-wrap items-center justify-end gap-2">
                          {!pausedEntry && (
                            <button
                              type="button"
                              className="app-button app-button--primary app-button--sm shrink-0"
                              disabled={
                                !!activeItemTask ||
                                store.busy ||
                                checkingSnapshots ||
                                !!readyPath ||
                                group.missingParts > 0
                              }
                              title={
                                readyPath
                                  ? t('ui.discoverInstalledAt', { path: normalizeDisplayPath(readyPath) })
                                  : undefined
                              }
                              aria-label={`${action}: ${displayPath}`}
                              onClick={() => void downloadSnapshot(group)}
                            >
                              <StableLabel
                                value={action}
                                labels={[
                                  t('extra.download'),
                                  t('extra.downloading'),
                                  modelCopy.retry,
                                  t('ui.discoverInstalled'),
                                ]}
                              />
                            </button>
                          )}
                          {readyPath && (
                            <button
                              type="button"
                              className="app-button app-button--ghost app-button--sm"
                              aria-label={`${modelCopy.configure}: ${displayPath}`}
                              onClick={() => configureDownloaded({ path: readyPath, projector: false })}
                            >
                              {modelCopy.configure}
                            </button>
                          )}
                        </div>
                      </div>
                      {activeItemTask && (
                        <InlineActiveTransfer task={activeItemTask} onCancel={(taskId) => void cancel(taskId)} t={t} />
                      )}
                      {pausedEntry && (
                        <InlinePausedTransfer
                          entry={pausedEntry}
                          label={formatModelLabel(pausedEntry.label || displayPath)}
                          busy={resumingIds.has(pausedEntry.id) || discardingIds.has(pausedEntry.id)}
                          serverBlocked={store.busy}
                          onResume={(entry) => void resumePending(entry)}
                          onDiscard={requestDiscard}
                          t={t}
                        />
                      )}
                      {incomplete && !readyPath && !pausedEntry && !activeItemTask && (
                        <p role="status" className="text-xs ui-color-warning">
                          {providerCopy[locale].files}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          )}

          {!loadingFiles && filteredGgufGroups.length > 0 && (
            <div
              role="list"
              className={`space-y-1.5 px-4 py-3${filteredSafetensorsGroups.length > 0 ? " border-t ui-border-color-border" : ""}`}
            >
              {filteredGgufGroups.map((group) => {
                const { file } = group;
                const partPaths = new Set(group.files.map((part) => part.path));
                const activeItemTask = activeDownloads.find(
                  (task) =>
                    task.repoId === selected.id &&
                    task.downloadKind === 'gguf' &&
                    (!task.modelsDir || task.modelsDir === modelsDir) &&
                    !!task.filePath &&
                    partPaths.has(task.filePath),
                );
                const pausedEntry = !activeItemTask
                  ? pending.find(
                      (entry) =>
                        entry.repo_id === selected.id &&
                        !entry.snapshot &&
                        entry.models_dir === modelsDir &&
                        !!entry.file_path &&
                        partPaths.has(entry.file_path),
                    )
                  : undefined;
                const displayFilePath = normalizeDisplayPath(group.displayPath);
                const firstPresent = installed[file.path];
                const present =
                  firstPresent?.missing_shards.length === 0 && group.files.every((part) => installed[part.path])
                    ? firstPresent
                    : undefined;
                const completed = currentDownloadedChoices.find(
                  (choice) => !choice.selected_file && !!choice.filePath && partPaths.has(choice.filePath),
                );
                const readyPath = present?.local_path ?? completed?.path;
                const missing =
                  firstPresent?.missing_shards.length ??
                  (shardTotal(file.path)
                    ? shardTotal(file.path)! - group.files.filter((part) => installed[part.path]).length
                    : 0);
                const downloadCompanions = includeCompanions && file.companions_available;
                const downloadActionLabel =
                  present && !downloadCompanions
                    ? t("ui.discoverInstalled")
                    : activeItemTask
                      ? t("extra.downloading")
                      : file.is_mmproj
                        ? t("extra.downloadProjector")
                        : t("extra.download");
                const blockedReason = present
                  ? t("ui.discoverInstalledAt", { path: normalizeDisplayPath(present.local_path) })
                  : checkingInstalled
                    ? t("ui.discoverInstalledChecking")
                    : undefined;
                return (
                  <div key={file.path} role="listitem" className="app-list-row discover-file-row">
                    <div className="discover-file-row__main">
                      <div className="min-w-0 flex-[1_1_12rem]">
                        <div className="app-text-wrap text-sm font-medium ui-color-ink" title={displayFilePath}>
                          {displayFilePath}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-2 text-xs tabular-nums ui-color-faint">
                          <span>{formatBytes(group.sizeBytes)}</span>
                          <span>{file.is_mmproj ? t("ui.visionProjector") : quantLabel(file.path)}</span>
                          {shardTotal(file.path) && (
                            <Badge>{t('ui.modelShards', { count: shardTotal(file.path)! })}</Badge>
                          )}
                          {group.files.some((part) => part.oid) && <span>{t("ui.checksumMetadata")}</span>}
                          {missing > 0 && group.files.some((part) => installed[part.path]) && (
                            <Badge tone="warning">
                              {t('ui.modelShardsMissing', {
                                count: missing,
                                total: shardTotal(file.path) ?? missing,
                              })}
                            </Badge>
                          )}
                        </div>
                      </div>
                      <div className="ms-auto flex max-w-full flex-wrap items-center justify-end gap-2">
                        {!pausedEntry && (
                          <button
                            type="button"
                            onClick={() => {
                              if (present && !downloadCompanions) return;
                              void download(group);
                            }}
                            disabled={
                              !!activeItemTask || store.busy || (!!present && !downloadCompanions) || checkingInstalled
                            }
                            title={blockedReason}
                            aria-label={`${downloadActionLabel}: ${displayFilePath}`}
                            className="app-button app-button--primary app-button--sm shrink-0"
                          >
                            <StableLabel
                              value={downloadActionLabel}
                              labels={[
                                t("extra.download"),
                                t("extra.downloadProjector"),
                                t("extra.downloading"),
                                t("ui.discoverInstalled"),
                              ]}
                            />
                          </button>
                        )}
                        {readyPath && (
                          <button
                            type="button"
                            className="app-button app-button--ghost app-button--sm"
                            aria-label={`${modelCopy.configure}: ${displayFilePath}`}
                            onClick={() => configureDownloaded({ path: readyPath, projector: file.is_mmproj })}
                          >
                            {modelCopy.configure}
                          </button>
                        )}
                      </div>
                    </div>
                    {activeItemTask && (
                      <InlineActiveTransfer task={activeItemTask} onCancel={(taskId) => void cancel(taskId)} t={t} />
                    )}
                    {pausedEntry && (
                      <InlinePausedTransfer
                        entry={pausedEntry}
                        label={formatModelLabel(pausedEntry.label || displayFilePath)}
                        busy={resumingIds.has(pausedEntry.id) || discardingIds.has(pausedEntry.id)}
                        serverBlocked={store.busy}
                        onResume={(entry) => void resumePending(entry)}
                        onDiscard={requestDiscard}
                        t={t}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
