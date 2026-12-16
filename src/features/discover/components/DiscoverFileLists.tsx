import StableLabel from '@/shared/components/display/StableLabel';
import Badge from '@/shared/components/display/Badge';
import { providerCopy } from '@/shared/i18n/copy/providerCopy';
import { formatModelLabel, normalizeDisplayPath } from '@/shared/lib/displayPaths';
import { InlineActiveTransfer, InlinePausedTransfer } from './DiscoverTransfers';
import {
  formatBytes,
  type groupHfFiles,
  type groupSafetensorsFiles,
  quantLabel,
  safetensorsGroupLabel,
  selectedBundleContains,
  shardTotal,
} from '../lib/discoverUtils';
import type { useDiscoverController } from '../hooks/useDiscoverController';

type DiscoverController = ReturnType<typeof useDiscoverController>;
type SafetensorsGroups = ReturnType<typeof groupSafetensorsFiles>;
type GgufGroups = ReturnType<typeof groupHfFiles>;

export function DiscoverSafetensorsList({
  controller,
  selectedId,
  groups,
}: {
  controller: DiscoverController;
  selectedId: string;
  groups: SafetensorsGroups;
}) {
  const {
    store,
    t,
    locale,
    modelCopy,
    modelsDir,
    activeDownloads,
    cancel,
    pending,
    resumingIds,
    discardingIds,
    resumePending,
    requestDiscard,
    currentDownloadedChoices,
    configureDownloaded,
    downloadSnapshot,
    checkingSnapshots,
    repoSnapshots,
  } = controller;

  return (
    <>
      <p className="px-4 py-2 text-xs ui-color-muted">{providerCopy[locale].safetensorsBundle}</p>
      <div role="list" className="space-y-1.5 px-4 py-3">
        {groups.map((group) => {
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
              task.repoId === selectedId &&
              task.downloadKind === 'snapshot' &&
              task.filePath === path &&
              (!task.modelsDir || task.modelsDir === modelsDir),
          );
          const pausedEntry = !activeItemTask
            ? pending.find(
                (entry) =>
                  entry.repo_id === selectedId &&
                  entry.snapshot &&
                  entry.file_path === path &&
                  entry.models_dir === modelsDir,
              )
            : undefined;
          const displayPath = normalizeDisplayPath(safetensorsGroupLabel(selectedId, group.displayPath));
          const displayFilePath = normalizeDisplayPath(group.displayPath);
          const repoShort = selectedId.split('/').at(-1) || selectedId;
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
                  <div className="discover-file-row__title text-sm font-medium ui-color-ink" title={displayPath}>
                    <div className="app-text-wrap discover-file-row__path">{displayFilePath}</div>
                    {repoShort !== displayFilePath && (
                      <div className="discover-file-row__repo">{repoShort}</div>
                    )}
                  </div>
                  <div className="discover-file-row__specs text-xs tabular-nums ui-color-faint">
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
                  </div>
                  {group.files.some((part) => part.oid) && (
                    <div className="discover-file-row__checksum">{t('ui.checksumMetadata')}</div>
                  )}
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
  );
}

export function DiscoverGgufList({
  controller,
  selectedId,
  groups,
  hasTopDivider,
}: {
  controller: DiscoverController;
  selectedId: string;
  groups: GgufGroups;
  hasTopDivider: boolean;
}) {
  const {
    store,
    t,
    modelCopy,
    modelsDir,
    activeDownloads,
    cancel,
    pending,
    resumingIds,
    discardingIds,
    resumePending,
    requestDiscard,
    currentDownloadedChoices,
    configureDownloaded,
    checkingInstalled,
    includeCompanions,
    installed,
    download,
  } = controller;

  return (
    <div
      role="list"
      className={`space-y-1.5 px-4 py-3${hasTopDivider ? " border-t ui-border-color-border" : ""}`}
    >
      {groups.map((group) => {
        const { file } = group;
        const partPaths = new Set(group.files.map((part) => part.path));
        const activeItemTask = activeDownloads.find(
          (task) =>
            task.repoId === selectedId &&
            task.downloadKind === 'gguf' &&
            (!task.modelsDir || task.modelsDir === modelsDir) &&
            !!task.filePath &&
            partPaths.has(task.filePath),
        );
        const pausedEntry = !activeItemTask
          ? pending.find(
              (entry) =>
                entry.repo_id === selectedId &&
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
                <div className="discover-file-row__specs text-xs tabular-nums ui-color-faint">
                  <span>{formatBytes(group.sizeBytes)}</span>
                  <span>{file.is_mmproj ? t("ui.visionProjector") : quantLabel(file.path)}</span>
                  {shardTotal(file.path) && (
                    <Badge>{t('ui.modelShards', { count: shardTotal(file.path)! })}</Badge>
                  )}
                  {missing > 0 && group.files.some((part) => installed[part.path]) && (
                    <Badge tone="warning">
                      {t('ui.modelShardsMissing', {
                        count: missing,
                        total: shardTotal(file.path) ?? missing,
                      })}
                    </Badge>
                  )}
                </div>
                {group.files.some((part) => part.oid) && (
                  <div className="discover-file-row__checksum">{t("ui.checksumMetadata")}</div>
                )}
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
  );
}
