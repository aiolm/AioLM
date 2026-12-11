import type { ProviderId } from '../../../shared/api/providers';
import { getTaskSnapshot, type AppTask } from '../../../shared/state/taskRegistry';

export const PROVIDER_ENVIRONMENT_TASK_ID = 'provider-environment-operation';
const MANAGED_INSTALL_TASK_PREFIX = 'provider-runtime-install-';

export function managedInstallTaskId(provider: ProviderId): string {
  return `${MANAGED_INSTALL_TASK_PREFIX}${provider}`;
}

export function activeProviderOperation(tasks: readonly AppTask[] = getTaskSnapshot()): AppTask | undefined {
  return tasks.find(task =>
    (task.state === 'running' || task.state === 'cancelling')
    && (task.id === PROVIDER_ENVIRONMENT_TASK_ID || task.id.startsWith(MANAGED_INSTALL_TASK_PREFIX)),
  );
}
