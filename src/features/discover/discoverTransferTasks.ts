import { isDownloadTaskActive } from '../../shared/state/modelDownloadTask';
import { finishTask, getModelDownloadSnapshot, getTask, type AppTask } from '../../shared/state/taskRegistry';
import type { TransferCancel } from './discoverControllerTypes';

export const hasActiveDownloadMatching = (predicate: (task: AppTask) => boolean): boolean =>
  getModelDownloadSnapshot().some(
    (task) => isDownloadTaskActive(task) && predicate(task),
  );

export const ownsTransferTask = (taskId: string, cancelToken: TransferCancel | null): boolean =>
  cancelToken !== null && getTask(taskId)?.cancel === cancelToken;

export const finishTransferTask = (
  taskId: string,
  cancelToken: TransferCancel | null,
  state: 'completed' | 'cancelled' | 'failed',
  detail?: string,
) => {
  if (ownsTransferTask(taskId, cancelToken)) finishTask(taskId, state, detail);
};
