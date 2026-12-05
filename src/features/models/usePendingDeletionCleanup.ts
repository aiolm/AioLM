import { useEffect, useRef } from 'react';
import * as api from '../../shared/api/index';
import { forgetExecution } from '../../shared/state/modelExecutionState';
import type { AppStore } from '../../shared/state/store';
import { referenceCleanup } from './modelDeletionRelease';

/**
 * Finish the reference cleanup of a deletion an earlier run completed but
 * exited before saving its cleanup. Runs once the settings are loaded, through
 * the same save queue as every other edit, and drops each record only after
 * its cleanup is saved; one that fails stays for the next start.
 */
export function usePendingDeletionCleanup(store: Pick<AppStore, 'cfg' | 'getConfig' | 'updateConfig'>) {
  const loaded = store.cfg != null;
  const latest = useRef(store);
  latest.current = store;
  const started = useRef(false);
  useEffect(() => {
    if (!loaded || started.current || !api.isNativeRuntimeAvailable()) return;
    started.current = true;
    void (async () => {
      let pending: api.PendingModelDeletionCleanup[];
      try {
        pending = await api.pendingModelDeletionCleanups();
      } catch {
        return;
      }
      for (const { id, paths, plan } of pending) {
        try {
          const current = latest.current.getConfig();
          if (current && Object.keys(referenceCleanup(current, plan, paths)).length > 0) {
            await latest.current.updateConfig(value => referenceCleanup(value, plan, paths));
          }
          for (const path of paths) forgetExecution(path);
          await api.finishModelDeletion(id);
        } catch {
          // Kept for the next start.
        }
      }
    })();
  }, [loaded]);
}
