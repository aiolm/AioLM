import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { PendingDownload, PendingRuntimeDownload } from "@/shared/api/types";
import { shouldConfirmDestructive } from "@/shared/config/preferences";
import { useI18n } from "@/shared/i18n/i18n";
import { formatModelLabel } from "@/shared/lib/displayPaths";
import { isDownloadTaskActive } from "@/shared/state/modelDownloadTask";
import {
  clearPendingDownloadsError,
  discardPendingDownload,
  dismissCompletedDownload,
  findActiveDownloadForPending,
  refreshPendingDownloads,
  usePendingDownloadsStore,
} from "@/shared/state/pendingDownloadsStore";
import {
  clearRuntimePendingError,
  discardRuntimeDownload,
  findActiveDownloadForRuntimePending,
  refreshRuntimePendingDownloads,
} from "../../lib/runtimePendingStore";
import { useRuntimePendingStore } from "../../hooks/useRuntimePendingStore";
import { dismissTask, useDownloadCenterTasks } from "@/shared/state/taskRegistry";
import { activityCenterCopy } from "../../copy/activityCenterCopy";
import ConfirmDialog from "@/shared/components/feedback/ConfirmDialog";
import DownloadActiveGroup from "./DownloadActiveGroup";
import { formatRuntimeEntryName } from "../../lib/downloadFormatters";
import DownloadHistoryGroups from "./DownloadHistoryGroups";
import DownloadPausedGroup from "./DownloadPausedGroup";
import FeedbackBanner from "@/shared/components/feedback/FeedbackBanner";
import { headerPopoverStyle, useExclusiveHeaderPopover, useHeaderPopoverPosition } from "../../hooks/useHeaderPopoverPosition";

export default function DownloadsCenter({
  onConfigureModel,
}: {
  onConfigureModel?: (record: { path: string; projector?: boolean }) => void;
}) {
  const { locale, t } = useI18n();
  const copy = activityCenterCopy(locale);
  const downloads = useDownloadCenterTasks();
  const pendingStore = usePendingDownloadsStore();
  const runtimePending = useRuntimePendingStore();
  const [open, setOpen] = useState(false);
  const [pendingDiscard, setPendingDiscard] = useState<
    | { kind: "hf"; entry: PendingDownload }
    | { kind: "runtime"; entry: PendingRuntimeDownload }
    | null
  >(null);
  const popoverId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLElement>(null);
  const previousActiveIds = useRef<Set<string>>(new Set());
  const previousRuntimeActiveKey = useRef<string | null>(null);
  const seenFailures = useRef<Set<string>>(new Set());

  useEffect(() => {
    void refreshPendingDownloads();
    void refreshRuntimePendingDownloads();
  }, []);

  const active = useMemo(() => downloads.filter(isDownloadTaskActive), [downloads]);
  const failed = useMemo(
    () => downloads.filter((task) => task.state === "failed" || task.state === "crashed"),
    [downloads],
  );
  const completedTasks = useMemo(
    () => downloads.filter((task) => task.state === "completed"),
    [downloads],
  );

  // Resync interrupted transfers whenever any active model download finishes or pauses elsewhere.
  useEffect(() => {
    const nextIds = new Set(
      active.filter((task) => task.kind === "model-download").map((task) => task.id),
    );
    let ended = false;
    for (const prevId of previousActiveIds.current) {
      if (!nextIds.has(prevId)) {
        ended = true;
        break;
      }
    }
    previousActiveIds.current = nextIds;
    if (ended) void refreshPendingDownloads({ force: true });
  }, [active]);

  // Re-read pending engine archives when an active runtime install completes, cancels, or fails.
  useEffect(() => {
    const activeRuntime = active.some((task) => task.downloadKind === "runtime");
    if (previousRuntimeActiveKey.current && !activeRuntime) {
      void refreshRuntimePendingDownloads();
    }
    previousRuntimeActiveKey.current = activeRuntime ? "active" : null;
  }, [active]);

  const paused = useMemo(
    () =>
      pendingStore.entries.filter(
        (entry) =>
          !pendingStore.resumingIds.has(entry.id) &&
          !findActiveDownloadForPending(entry, active),
      ),
    [pendingStore.entries, pendingStore.resumingIds, active],
  );

  const runtimePaused = useMemo(
    () =>
      runtimePending.entries.filter(
        (entry) =>
          !runtimePending.resumingIds.has(entry.id) &&
          !findActiveDownloadForRuntimePending(entry, active),
      ),
    [runtimePending.entries, runtimePending.resumingIds, active],
  );

  const visibleCompleted = useMemo(() => {
    const activeLabels = new Set(active.map((item) => item.label));
    return pendingStore.completed.filter((record) => !activeLabels.has(record.label));
  }, [active, pendingStore.completed]);

  const unmatchedCompletedTasks = useMemo(() => {
    const recordLabels = new Set(visibleCompleted.map((item) => item.label));
    return completedTasks.filter((task) => !recordLabels.has(task.label));
  }, [completedTasks, visibleCompleted]);

  const totalItems =
    active.length +
    paused.length +
    runtimePaused.length +
    failed.length +
    visibleCompleted.length +
    unmatchedCompletedTasks.length;

  useEffect(() => {
    const currentFailureKeys = new Set(
      failed.map((task) => JSON.stringify([task.id, task.startedAt])),
    );
    for (const oldKey of seenFailures.current) {
      if (!currentFailureKeys.has(oldKey)) seenFailures.current.delete(oldKey);
    }
    let hasNewFailure = false;
    for (const key of currentFailureKeys) {
      if (!seenFailures.current.has(key)) {
        seenFailures.current.add(key);
        hasNewFailure = true;
      }
    }
    if (hasNewFailure) setOpen(true);
  }, [failed]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (pendingDiscard) return;
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || pendingDiscard) return;
      event.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, pendingDiscard]);

  const position = useHeaderPopoverPosition({
    open,
    triggerRef,
    panelRef: popoverRef,
    preferredWidth: 440,
  });
  useExclusiveHeaderPopover(popoverId, open, () => setOpen(false));

  const knownTotals = active.filter((task) => (task.total ?? 0) > 0 && task.received !== undefined);
  const aggregateTotal = knownTotals.reduce((sum, task) => sum + (task.total ?? 0), 0);
  const aggregateReceived = knownTotals.reduce(
    (sum, task) => sum + Math.min(task.received ?? 0, task.total ?? 0),
    0,
  );
  const aggregatePercent =
    aggregateTotal > 0
      ? Math.min(100, Math.max(0, (aggregateReceived / aggregateTotal) * 100))
      : undefined;

  const summaryParts: string[] = [];
  if (active.length > 0) {
    summaryParts.push(
      aggregatePercent !== undefined
        ? `${copy.activeCount(active.length)} (${Math.round(aggregatePercent)}%)`
        : copy.activeCount(active.length),
    );
  }
  if (paused.length + runtimePaused.length > 0) {
    summaryParts.push(copy.pausedCount(paused.length + runtimePaused.length));
  }
  if (failed.length > 0 || pendingStore.error || runtimePending.error) {
    summaryParts.push(`${failed.length || 1} ${copy.failedSection}`);
  }
  const triggerAriaLabel =
    summaryParts.length > 0 ? `${copy.downloadsTitle}: ${summaryParts.join(", ")}` : copy.downloadsTitle;

  const completedCount = visibleCompleted.length + unmatchedCompletedTasks.length;
  const badgeCount =
    failed.length > 0
      ? failed.length
      : active.length > 0
        ? active.length
        : paused.length + runtimePaused.length > 0
          ? paused.length + runtimePaused.length
          : 0;
  const hasErrorBadge = failed.length > 0 || Boolean(pendingStore.error || runtimePending.error);
  const hasReadyDot = badgeCount === 0 && !hasErrorBadge && completedCount > 0;

  const requestDiscard = (entry: PendingDownload) => {
    if (shouldConfirmDestructive()) {
      setPendingDiscard({ kind: "hf", entry });
      return;
    }
    void discardPendingDownload(entry.id);
  };

  const requestRuntimeDiscard = (entry: PendingRuntimeDownload) => {
    if (shouldConfirmDestructive()) {
      setPendingDiscard({ kind: "runtime", entry });
      return;
    }
    void discardRuntimeDownload(entry.id);
  };

  // Clear-all drops failed and completed history without touching active or paused transfers.
  const clearableCount =
    failed.length + unmatchedCompletedTasks.length + visibleCompleted.length + (pendingStore.error ? 1 : 0) + (runtimePending.error ? 1 : 0);
  const clearAll = () => {
    for (const task of failed) dismissTask(task.id);
    for (const task of unmatchedCompletedTasks) dismissTask(task.id);
    for (const record of pendingStore.completed) dismissCompletedDownload(record.id);
    if (pendingStore.error) clearPendingDownloadsError();
    if (runtimePending.error) clearRuntimePendingError();
  };

  return (
    <div className="aiolm-header-center">
      <button
        ref={triggerRef}
        type="button"
        className={`app-icon-button aiolm-header-icon-btn${active.length > 0 ? " is-active" : ""}${hasErrorBadge ? " is-error" : ""}${totalItems > 0 ? " has-items" : ""}`}
        aria-label={triggerAriaLabel}
        title={triggerAriaLabel}
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        data-testid="downloads-center-trigger"
        onClick={() => setOpen((current) => !current)}
      >
        <svg
          aria-hidden="true"
          width="16"
          height="16"
          viewBox="0 0 20 20"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M10 3.5v9M6.5 9 10 12.5 13.5 9M4 16h12" />
        </svg>
        {(badgeCount > 0 || hasErrorBadge) ? (
          <span
            className={`aiolm-header-icon-badge${hasErrorBadge ? " is-error" : active.length > 0 ? " is-accent" : ""}`}
            data-testid="downloads-center-badge"
            aria-hidden="true"
          >
            {hasErrorBadge && badgeCount === 0 ? "!" : badgeCount > 9 ? "9+" : badgeCount}
          </span>
        ) : (
          hasReadyDot && <span className="aiolm-header-icon-dot" aria-hidden="true" />
        )}
      </button>

      {open && (
        <section
          ref={popoverRef}
          id={popoverId}
          className="aiolm-header-popover aiolm-header-popover--downloads"
          aria-label={copy.downloadsTitle}
          data-testid="downloads-center-popover"
          style={headerPopoverStyle(position)}
        >
          <div className="aiolm-header-popover__head">
            <h2 className="aiolm-header-popover__title">{copy.downloadsTitle}</h2>
            {clearableCount > 0 && (
              <button
                type="button"
                className="app-button app-button--ghost app-button--sm"
                data-testid="downloads-center-clear"
                onClick={clearAll}
              >
                {copy.clearAll}
              </button>
            )}
            <button
              type="button"
              className="app-icon-button app-icon-button--sm"
              aria-label={copy.closePopover}
              onClick={() => setOpen(false)}
            >
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                <path d="M3 3 9 9M9 3 3 9" />
              </svg>
            </button>
          </div>

          <div className="aiolm-header-popover__body">
            {pendingStore.error && (
              <FeedbackBanner tone="error" onDismiss={clearPendingDownloadsError}>
                {pendingStore.error}
              </FeedbackBanner>
            )}
            {runtimePending.error && (
              <FeedbackBanner tone="error" onDismiss={clearRuntimePendingError}>
                {runtimePending.error}
              </FeedbackBanner>
            )}

            {totalItems === 0 && !pendingStore.refreshing && !runtimePending.refreshing && (
              <p className="aiolm-header-popover__empty">{copy.emptyDownloads}</p>
            )}

            <DownloadActiveGroup active={active} title={copy.activeSection} t={t} />
            <DownloadPausedGroup
              paused={paused}
              runtimePaused={runtimePaused}
              discardingIds={pendingStore.discardingIds}
              resumingIds={pendingStore.resumingIds}
              runtimeDiscardingIds={runtimePending.discardingIds}
              runtimeResumingIds={runtimePending.resumingIds}
              title={copy.pausedSection}
              locale={locale}
              t={t}
              onRequestDiscard={requestDiscard}
              onRequestRuntimeDiscard={requestRuntimeDiscard}
            />
            <DownloadHistoryGroups
              failed={failed}
              visibleCompleted={visibleCompleted}
              unmatchedCompletedTasks={unmatchedCompletedTasks}
              failedSectionTitle={copy.failedSection}
              completedSectionTitle={copy.completedSection}
              configureActionLabel={copy.configureAction}
              t={t}
              onConfigureModel={onConfigureModel}
              onClosePopover={() => setOpen(false)}
            />
          </div>
        </section>
      )}

      <ConfirmDialog
        open={pendingDiscard !== null}
        title={t("ui.pendingDiscardTitle")}
        description={t("ui.pendingDiscardBody", {
          file:
            pendingDiscard?.kind === "hf"
              ? formatModelLabel(pendingDiscard.entry.label ?? "")
              : pendingDiscard
                ? formatRuntimeEntryName(pendingDiscard.entry, locale, t)
                : "",
        })}
        confirmLabel={t("ui.pendingDiscard")}
        cancelLabel={t("common.cancel")}
        confirmIcon="delete"
        tone="danger"
        onCancel={() => setPendingDiscard(null)}
        onConfirm={() => {
          const choice = pendingDiscard;
          setPendingDiscard(null);
          if (choice?.kind === "hf") void discardPendingDownload(choice.entry.id);
          else if (choice) void discardRuntimeDownload(choice.entry.id);
        }}
      />
    </div>
  );
}
