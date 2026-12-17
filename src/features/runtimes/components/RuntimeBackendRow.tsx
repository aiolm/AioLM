import StableLabel from "@/shared/components/display/StableLabel";
import StatusBadge from "@/shared/components/display/StatusBadge";
import ProgressBar from "@/shared/components/display/ProgressBar";
import { LocalTaskCancelButton } from "@/shared/components/tasks/TaskCancellation";
import type * as api from "@/shared/api/types";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import { buildPhaseLabelKey, formatRuntimeVersion, isRuntimeDownloadPhase, runtimeRowAction } from "@/shared/runtime/runtimeUtils";
import { normalizeDisplayPath, normalizeDisplayText } from "@/shared/lib/displayPaths";
import { formatBytes, formatMebibytes, formatSpeedBps } from "@/shared/lib/units";
import type { UnifiedKey, TranslationVars } from "@/shared/i18n/i18nUnified";
import { prSourceTitle, type BackendRow } from "../lib/runtimesHelpers";
import { fitLabelOf, prerequisiteBadgeOf, prerequisiteNoteOf, reasonText, stateOf, suitabilityOf } from "../lib/runtimeRowPresentation";

export interface RuntimeBackendRowProps {
  t: (key: UnifiedKey, vars?: TranslationVars) => string;
  locale: Locale;
  row: BackendRow;
  device: api.DeviceReport | null;
  /** Why a loaded model keeps this build from being installed or removed now, if it does. */
  modelHold: (backend: string, build: string) => string | null;
  runtimeBusy: boolean;
  /** Whether this build may not be removed now; defaults to any runtime work. */
  removalBlocked?: (backend: string, build: string) => boolean;
  prBusy: boolean;
  bundleBusy: boolean;
  cancelBusy: boolean;
  downloadSpeedBps?: number;
  onBlockedAction?: (message: string) => void;
  onCancelInstall: () => void;
  onInstall: (backend: string) => void;
  onUninstall: (backend: string, build: string) => void;
}

/** One backend as a group: name, fit and status inline, the latest release and
 * its install action on the same line, then installed versions as indented rows
 * with an aligned size and inline Remove action. */
export default function RuntimeBackendRow({
  t, locale, row, device, modelHold, runtimeBusy, removalBlocked = () => runtimeBusy, prBusy, bundleBusy, cancelBusy, downloadSpeedBps,
  onBlockedAction, onCancelInstall, onInstall, onUninstall,
}: RuntimeBackendRowProps) {
  const state = stateOf(locale, row);
  const info = row.latest;
  const latestPending = !info && !row.latestErr && row.latestLoaded === false;
  const latestInstalled = info ? row.installed.find((item) => item.build === info.build) : undefined;
  const newestInstalled = !!latestInstalled;
  // Only the same build's install record may name the latest release's version.
  const latestVersion = formatRuntimeVersion(info?.build ?? "", latestInstalled?.version);
  const rowAction = runtimeRowAction({ busy: row.busy, newestInstalled });
  const backendName = t(`ui.${row.label}`, { id: row.backend });
  const suitability = device ? suitabilityOf(device, row.backend) : undefined;
  const fit = suitability?.fit ?? (device ? "compatible" : null);
  const reason = suitability ? reasonText(locale, suitability) : "";
  const prereqBadge = prerequisiteBadgeOf(locale, suitability);
  const prereqNote = prerequisiteNoteOf(locale, suitability);
  const installBlockedReason = (info && modelHold(row.backend, info.build))
    || (prBusy
      ? t("ui.installingPr")
      : bundleBusy
        ? t("ui.runtimeBundleWorking")
        : runtimeBusy && !row.busy ? t("ui.runtimeOperationInProgress") : !info ? t("ui.noLatestResolved") : null);
  const isDownloadProgress = Boolean(row.progress && isRuntimeDownloadPhase(row.progress.phase));
  const showBytes = Boolean(
    row.progress && isDownloadProgress && (row.progress.total > 0 || row.progress.received > 0),
  );
  const progressPercent =
    row.progress && isDownloadProgress && row.progress.total > 0
      ? Math.min(100, Math.round((row.progress.received / row.progress.total) * 100))
      : undefined;
  const progressDetail = (() => {
    if (!row.progress || !showBytes) return null;
    const moved = row.progress.total > 0
      ? `${formatBytes(row.progress.received)} / ${formatBytes(row.progress.total)}`
      : formatBytes(row.progress.received);
    if (downloadSpeedBps !== undefined && Number.isFinite(downloadSpeedBps) && downloadSpeedBps >= 0) {
      return `${moved} · ${formatSpeedBps(downloadSpeedBps)}`;
    }
    return moved;
  })();
  return (
    <section className={`runtime-group${row.busy ? " is-busy" : ""}`} aria-labelledby={`runtime-${row.backend}`} aria-busy={row.busy}>
      <div className="runtime-group__header">
        <div className="runtime-group__identity">
          <div className="runtime-group__title">
            <h4 id={`runtime-${row.backend}`} className="runtime-group__name">{backendName}</h4>
            {fit && <span className={`runtime-group__fit is-${fit}`}>{fitLabelOf(locale, fit)}</span>}
            {prereqBadge && <span className="runtime-group__prereq">{prereqBadge}</span>}
            {row.installed.length > 0 || row.busy ? <StatusBadge className={`runtime-group__state is-${state.tone}`} label={state.label} tone={state.tone} /> : null}
          </div>
          <p className="runtime-group__note">{t(`ui.${row.note}`)}</p>
          {reason && <p className="runtime-group__reason">{normalizeDisplayText(reason)}</p>}
          {prereqNote && <p className="runtime-group__hint">{prereqNote}</p>}
        </div>
        <div className={`runtime-group__latest runtime-latest-slot ${info || latestPending ? "" : "is-error"}`}>
          {info
            ? (
              <span className="app-text-wrap runtime-group__latest-info">
                <span>{t("ui.latestBuild")} <span className="runtime-number">{latestVersion}</span></span>
                <span className="runtime-group__digest">{info.digest ? t("ui.digestPublished") : t("ui.digestUnavailable")}</span>
              </span>
            )
            : latestPending
              ? <span className="app-text-wrap" role="status">{t("ui.checking")}</span>
              : <span className="app-text-wrap">{t("ui.latestUnavailable")}{row.latestErr ? `: ${normalizeDisplayText(row.latestErr)}` : ` ${t("ui.latestUnavailableRetry")}`}</span>}
        </div>
        <div className="runtime-group__action">
          {rowAction === "cancel" ? (
            <LocalTaskCancelButton taskId="runtime-operation" pending={cancelBusy} onClick={onCancelInstall} disabled={cancelBusy} className="app-button app-button--danger"><StableLabel value={cancelBusy ? t("ui.cancelling") : prBusy ? t("ui.cancelPrBuild") : t("ui.cancelInstall")} labels={[t("ui.cancelling"), t("ui.cancelPrBuild"), t("ui.cancelInstall")]} /></LocalTaskCancelButton>
          ) : rowAction === "install" ? (
            <button type="button" data-icon="download" onClick={() => installBlockedReason ? onBlockedAction?.(installBlockedReason) : onInstall(row.backend)} aria-disabled={installBlockedReason ? "true" : undefined} title={installBlockedReason ?? undefined} aria-label={`${info ? t("ui.installBuild", { build: latestVersion }) : t("ui.installLatest")}: ${backendName}`} className="app-button app-button--primary">
              <StableLabel value={info ? t("ui.installBuild", { build: latestVersion }) : t("ui.installLatest")} labels={[t("ui.installBuild", { build: latestVersion }), t("ui.installLatest")]} />
            </button>
          ) : null}
        </div>
      </div>

      {row.busy && row.progress && <div className="runtime-progress-slot">
        <div className="runtime-progress-label"><span>{t(`ui.${buildPhaseLabelKey(row.progress.phase)}`)}</span>{progressDetail && <span className="runtime-number">{progressDetail}</span>}</div>
        <ProgressBar label={t("ui.installedBuilds", { label: row.backend })} value={progressPercent} />
      </div>}

      {row.installed.length > 0 && <ul className="runtime-versions" aria-label={t("ui.installedBuilds", { label: backendName })}>
        {row.installed.map((item) => {
          const removalHeld = removalBlocked(row.backend, item.build);
          // The row's own exclusive work (a PR build) disables Remove outright, as
          // before; a download of another build leaves it usable.
          const uninstallBlockedReason = row.busy && removalHeld ? undefined : modelHold(row.backend, item.build) ?? (removalHeld ? t("ui.runtimeOperationInProgress") : null);
          const version = normalizeDisplayText(formatRuntimeVersion(item.build, item.version));
          return <li key={item.build} className="runtime-version" title={normalizeDisplayPath(item.dir)}>
            <span className="runtime-version__name" title={normalizeDisplayText(item.source?.commit ? prSourceTitle(locale, item.source) : item.version?.commit ? `commit ${item.version.commit}` : item.build)}>
              {item.source && <span className="runtime-version__tag">{t("ui.runtimePrBuild", { pr: item.source.pull_request })}</span>}
              {item.source && <code className="runtime-version__commit">{item.source.commit.slice(0, 7)}</code>}
              <span className="runtime-version__label">{version}</span>
            </span>
            <span className="runtime-version__size">{formatMebibytes(item.size_mb)}</span>
            <span className="runtime-version__actions">
              <button type="button" data-icon="delete" onClick={() => uninstallBlockedReason ? onBlockedAction?.(uninstallBlockedReason) : onUninstall(row.backend, item.build)} disabled={row.busy && removalHeld} aria-disabled={uninstallBlockedReason ? "true" : undefined} title={uninstallBlockedReason ?? undefined} aria-label={`${t("panel.remove")}: ${backendName} ${version}`} className="app-button app-button--ghost app-button--danger app-button--sm">{t("panel.remove")}</button>
            </span>
          </li>;
        })}
      </ul>}
    </section>
  );
}
