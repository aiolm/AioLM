import type { PendingDownload, PendingRuntimeDownload } from "@/shared/api/types";
import type { TranslateFn } from "@/shared/i18n/i18n";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import { formatModelLabel, normalizeDisplayText } from "@/shared/lib/displayPaths";
import { formatBytes } from "@/shared/lib/units";
import { resumePendingDownload } from "@/shared/state/pendingDownloadsStore";
import { resumeRuntimeDownload } from "../../lib/runtimePendingStore";
import ModelTile from "@/shared/components/model/ModelTile";
import ProgressBar from "@/shared/components/display/ProgressBar";
import { formatRuntimeEntryName, pendingPercent } from "../../lib/downloadFormatters";

interface DownloadPausedGroupProps {
  paused: PendingDownload[];
  runtimePaused: PendingRuntimeDownload[];
  discardingIds: ReadonlySet<string>;
  resumingIds: ReadonlySet<string>;
  runtimeDiscardingIds: ReadonlySet<string>;
  runtimeResumingIds: ReadonlySet<string>;
  title: string;
  locale: Locale;
  t: TranslateFn;
  onRequestDiscard: (entry: PendingDownload) => void;
  onRequestRuntimeDiscard: (entry: PendingRuntimeDownload) => void;
}

export default function DownloadPausedGroup({
  paused,
  runtimePaused,
  discardingIds,
  resumingIds,
  runtimeDiscardingIds,
  runtimeResumingIds,
  title,
  locale,
  t,
  onRequestDiscard,
  onRequestRuntimeDiscard,
}: DownloadPausedGroupProps) {
  if (paused.length + runtimePaused.length === 0) return null;

  return (
    <div className="aiolm-center-group">
      <h3 className="sr-only">{title}</h3>
      {paused.map((entry) => {
        const pct = pendingPercent(entry);
        const busy = discardingIds.has(entry.id) || resumingIds.has(entry.id);
        const name = formatModelLabel(entry.label || entry.repo_id);
        return (
          <div
            key={entry.id}
            className="aiolm-center-item"
            data-testid="download-center-paused-row"
            data-pending-id={entry.id}
          >
            <div className="aiolm-center-item__top">
              <ModelTile model={name} size={34} />
              <div className="aiolm-center-item__identity">
                <span className="aiolm-center-item__name" title={name}>
                  {name}
                </span>
                <span className="aiolm-center-item__meta">
                  <span>{entry.repo_id}</span>{" "}
                  <span>{title}, {formatBytes(entry.received)} / {formatBytes(entry.total)}</span>
                </span>
              </div>
              <div className="aiolm-center-item__actions">
                <button
                  type="button"
                  className="app-button app-button--secondary app-button--sm" data-icon="play"
                  disabled={busy}
                  aria-label={`${t("ui.pendingResume")}: ${name}`}
                  onClick={() => void resumePendingDownload(entry)}
                >
                  {t("ui.pendingResume")}
                </button>
                <button
                  type="button"
                  className="app-button app-button--ghost app-button--sm"
                  aria-label={`${t("ui.pendingDiscard")}: ${name}`}
                  disabled={busy}
                  onClick={() => onRequestDiscard(entry)}
                >
                  {t("ui.pendingDiscard")}
                </button>
              </div>
            </div>
            {pct !== undefined && <ProgressBar label={name} value={pct} />}
          </div>
        );
      })}
      {runtimePaused.map((entry) => {
        const busy = runtimeDiscardingIds.has(entry.id) || runtimeResumingIds.has(entry.id);
        const name = formatRuntimeEntryName(entry, locale, t);
        // Total becomes known once response headers arrive; before that, show staged bytes.
        const bytes =
          entry.total > 0
            ? `${formatBytes(entry.received)} / ${formatBytes(entry.total)}`
            : formatBytes(entry.received);
        return (
          <div
            key={entry.id}
            className="aiolm-center-item"
            data-testid="download-center-paused-row"
            data-runtime-pending-id={entry.id}
          >
            <div className="aiolm-center-item__top">
              <div className="aiolm-center-item__identity">
                <span className="aiolm-center-item__name" title={name}>
                  {name}
                </span>
                <span className="aiolm-center-item__meta">
                  <span>{normalizeDisplayText(entry.file_name)}</span>{" "}
                  <span>{title}, {bytes}</span>
                </span>
              </div>
              <div className="aiolm-center-item__actions">
                <button
                  type="button"
                  className="app-button app-button--secondary app-button--sm" data-icon="play"
                  disabled={busy}
                  aria-label={`${t("ui.pendingResume")}: ${name}`}
                  onClick={() => void resumeRuntimeDownload(entry, { label: name, locale })}
                >
                  {t("ui.pendingResume")}
                </button>
                <button
                  type="button"
                  className="app-button app-button--ghost app-button--sm"
                  aria-label={`${t("ui.pendingDiscard")}: ${name}`}
                  disabled={busy}
                  onClick={() => onRequestRuntimeDiscard(entry)}
                >
                  {t("ui.pendingDiscard")}
                </button>
              </div>
            </div>
            {entry.total > 0 && (
              <ProgressBar
                label={name}
                value={Math.min(100, Math.max(0, (entry.received / entry.total) * 100))}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}
