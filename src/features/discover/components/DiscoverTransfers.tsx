import ProgressBar from '@/shared/components/display/ProgressBar';
import StableLabel from '@/shared/components/display/StableLabel';
import { LocalTaskCancelButton } from '@/shared/components/tasks/TaskCancellation';
import { formatDuration } from '@/shared/lib/units';
import { estimateRemainingSeconds } from '@/shared/lib/transfer';
import type { PendingDownload } from '@/shared/api/index';
import type { AppTask } from '@/shared/state/taskRegistry';
import { formatBytes, formatSpeedBps } from '../lib/discoverUtils';
import type { useDiscoverController } from '../hooks/useDiscoverController';

type DiscoverTranslate = ReturnType<typeof useDiscoverController>['t'];

export function InlineActiveTransfer({
  task,
  onCancel,
  t,
}: {
  task: AppTask;
  onCancel: (taskId: string) => void;
  t: DiscoverTranslate;
}) {
  const received = task.received ?? 0;
  const total = task.total ?? 0;
  const percent = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : undefined;
  const speedBps = task.speedBps ?? null;
  const remainingSeconds = total > 0 ? estimateRemainingSeconds(received, total, speedBps) : null;
  const bytesText =
    total > 0
      ? t("ui.bytesOfTotal", { received: formatBytes(received), total: formatBytes(total) })
      : formatBytes(received);
  return (
    <div className="discover-row-transfer" role="status">
      <ProgressBar label={t("ui.downloadProgress")} value={percent} />
      <div className="discover-row-transfer__meta">
        <div className="discover-row-transfer__stats">
          <span className="discover-row-transfer__bytes" title={bytesText}>
            {bytesText}
          </span>
          <span
            className="discover-row-transfer__percent"
            aria-hidden={percent === undefined || undefined}
          >
            {percent !== undefined ? `${percent}%` : null}
          </span>
          <span
            className="discover-row-transfer__speed"
            aria-hidden={speedBps === null || undefined}
          >
            {speedBps !== null ? formatSpeedBps(speedBps) : null}
          </span>
          <span
            className="discover-row-transfer__eta"
            aria-hidden={remainingSeconds === null || undefined}
          >
            {remainingSeconds !== null
              ? t("ui.timeRemaining", { time: formatDuration(remainingSeconds) })
              : null}
          </span>
        </div>
        <span className="discover-row-transfer__actions">
          <LocalTaskCancelButton
            taskId={task.id}
            pending={task.state === "cancelling"}
            onClick={() => onCancel(task.id)}
            className="app-button app-button--ghost app-button--sm"
          >
            <StableLabel
              value={task.state === "cancelling" ? t("ui.taskCancelling") : t("ui.downloadPause")}
              labels={[t("ui.taskCancelling"), t("ui.downloadPause")]}
            />
          </LocalTaskCancelButton>
        </span>
      </div>
    </div>
  );
}

export function InlinePausedTransfer({
  entry,
  label,
  busy,
  serverBlocked,
  onResume,
  onDiscard,
  t,
}: {
  entry: PendingDownload;
  label: string;
  busy: boolean;
  serverBlocked: boolean;
  onResume: (entry: PendingDownload) => void;
  onDiscard: (entry: PendingDownload) => void;
  t: DiscoverTranslate;
}) {
  const percent =
    entry.total > 0 ? Math.min(100, Math.round((entry.received / entry.total) * 100)) : undefined;
  return (
    <div className="discover-row-transfer">
      <ProgressBar label={label} value={percent} />
      <div className="discover-row-transfer__meta">
        <span className="discover-row-transfer__paused-stats">
          <span>
            {t("ui.bytesOfTotal", {
              received: formatBytes(entry.received),
              total: formatBytes(entry.total),
            })}
          </span>
          {percent !== undefined && <>{' '}<span>{`${percent}%`}</span></>}
        </span>
        <span className="discover-row-transfer__actions">
          <button
            type="button"
            className="app-button app-button--primary app-button--sm"
            disabled={serverBlocked || busy}
            aria-label={`${t("ui.pendingResume")}: ${label}`}
            onClick={() => onResume(entry)}
          >
            {t("ui.pendingResume")}
          </button>
          <button
            type="button"
            className="app-button app-button--ghost app-button--sm"
            disabled={busy}
            aria-label={`${t("ui.pendingDiscard")}: ${label}`}
            onClick={() => onDiscard(entry)}
          >
            {t("ui.pendingDiscard")}
          </button>
        </span>
      </div>
    </div>
  );
}
