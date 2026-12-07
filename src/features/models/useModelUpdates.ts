import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { hfCheckModelUpdates, hfUpdateModel, type ModelUpdateStatus } from '../../shared/api/models';
import { hfCancelDownload } from '../../shared/api/commands';
import { isIpcErrorKind } from '../../shared/api/ipcError';
import {
  createDownloadId,
  getModelDownloadTasks,
  isDownloadTaskActive,
  modelDownloadTaskId,
  useModelDownloads,
} from '../../shared/state/modelDownloadTask';
import { finishTask, getTaskSnapshot, registerTask, subscribeTasks, updateTask } from '../../shared/state/taskRegistry';
import { modelDisplayName, modelPathIdentity } from '../../shared/lib/displayPaths';
import { resolveModelDisplayName } from '../../shared/lib/modelNames';
import { invalidateModelCatalog } from '../model-settings/useModelCatalog';

/** A successful scan, not a filtered or previously displayed model list. */
export interface ModelUpdateCatalog {
  paths: string[];
  directory: string;
}

const currentTask = (taskId: string) =>
  getTaskSnapshot().find(task => task.id === taskId);

export function useModelUpdates({ active, directory, catalog, isBlocked }: {
  active: boolean;
  directory: string;
  catalog: ModelUpdateCatalog | null;
  isBlocked: (path: string) => boolean;
}) {
  const downloadTasks = useModelDownloads();
  const directoryKey = modelPathIdentity(directory);
  const [request, setRequest] = useState(0);
  const [lookup, setLookup] = useState<{
    catalog: ModelUpdateCatalog;
    request: number;
    statuses: Record<string, ModelUpdateStatus>;
    checking: boolean;
    error?: string;
  } | null>(null);
  const [updatingKeys, setUpdatingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [failures, setFailures] = useState<{ directory: string; byKey: Record<string, string> }>({ directory: '', byKey: {} });
  const generation = useRef(0);
  const origins = useRef(new Map<string, { disposed: boolean }>());
  const lastKnownStatuses = useRef<{ directory: string; byKey: Map<string, ModelUpdateStatus> }>({ directory: '', byKey: new Map() });
  const settledLookupRef = useRef<{ catalog: ModelUpdateCatalog; directory: string; request: number } | null>(null);
  const context = useRef({ active, directory, directoryKey, catalog, isBlocked });
  context.current = { active, directory, directoryKey, catalog, isBlocked };
  const eligible = active && !!catalog && catalog.directory === directory;

  const activeUpdateKeys = useMemo(() => {
    const keys = new Set<string>(updatingKeys);
    for (const task of downloadTasks) {
      if (isDownloadTaskActive(task) && task.downloadKind === 'update' && task.filePath) {
        keys.add(modelPathIdentity(task.filePath));
      }
    }
    return keys;
  }, [updatingKeys, downloadTasks]);

  const isUpdating = useCallback(
    (path: string) => activeUpdateKeys.has(modelPathIdentity(path)),
    [activeUpdateKeys],
  );

  useEffect(() => {
    if (lastKnownStatuses.current.directory !== directoryKey) {
      lastKnownStatuses.current = { directory: directoryKey, byKey: new Map() };
    }
    setFailures(prev => (prev.directory === directoryKey || Object.keys(prev.byKey).length === 0) ? prev : { directory: directoryKey, byKey: {} });
  }, [directoryKey]);

  useEffect(() => {
    const activeOrigins = origins.current;
    return () => {
      for (const origin of activeOrigins.values()) {
        origin.disposed = true;
      }
    };
  }, []);

  useEffect(() => {
    const ownGeneration = ++generation.current;
    if (!eligible || !catalog) return;
    if (settledLookupRef.current?.catalog === catalog
      && settledLookupRef.current.directory === directory
      && settledLookupRef.current.request === request) return;
    settledLookupRef.current = null;
    setLookup({ catalog, request, statuses: {}, checking: true });
    if (catalog.paths.length === 0) {
      settledLookupRef.current = { catalog, directory, request };
      setLookup({ catalog, request, statuses: {}, checking: false });
      return;
    }
    void hfCheckModelUpdates(catalog.paths, directory).then(statuses => {
      if (generation.current !== ownGeneration) return;
      settledLookupRef.current = { catalog, directory, request };
      const known = lastKnownStatuses.current.directory === context.current.directoryKey
        ? lastKnownStatuses.current.byKey
        : new Map<string, ModelUpdateStatus>();
      const activeTasks = getModelDownloadTasks();
      const entries = statuses.map(status => {
        const key = modelPathIdentity(status.path);
        const taskActive = origins.current.has(key)
          || activeTasks.some(task => isDownloadTaskActive(task) && task.downloadKind === 'update' && !!task.filePath && modelPathIdentity(task.filePath) === key);
        if (status.error && taskActive) {
          const fallback = known.get(key);
          if (fallback) return [status.path, fallback] as const;
        }
        known.set(key, status);
        return [status.path, status] as const;
      });
      lastKnownStatuses.current = { directory: context.current.directoryKey, byKey: known };
      setLookup({ catalog, request, statuses: Object.fromEntries(entries), checking: false });
    }).catch(error => {
      if (generation.current !== ownGeneration) return;
      setLookup({ catalog, request, statuses: {}, checking: false, error: error instanceof Error ? error.message : String(error) });
    });
    return () => { generation.current += 1; };
  }, [eligible, catalog, directory, request]);

  const refresh = useCallback(() => {
    setFailures({ directory: context.current.directoryKey, byKey: {} });
    setRequest(value => value + 1);
  }, []);

  const dismissUpdateError = useCallback((path: string) => {
    const key = modelPathIdentity(path);
    setFailures(prev => {
      if (prev.directory !== directoryKey || !(key in prev.byKey)) return prev;
      const next = { ...prev.byKey };
      delete next[key];
      return { directory: prev.directory, byKey: next };
    });
  }, [directoryKey]);

  const update = async (path: string) => {
    const current = context.current;
    const key = modelPathIdentity(path);
    const status = lookup?.catalog === current.catalog && lookup.request === request && !lookup.checking
      ? lookup.statuses[path] : undefined;
    if (!current.active || !current.catalog || current.catalog.directory !== current.directory || current.isBlocked(path)
      || origins.current.has(key) || activeUpdateKeys.has(key)
      || status?.error || !status?.supported || !status.update_available || !status.latest_revision) return;
    const ownOrigin = { disposed: false };
    origins.current.set(key, ownOrigin);
    setUpdatingKeys(prev => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    setFailures(prev => {
      if (prev.directory !== current.directoryKey) return { directory: current.directoryKey, byKey: {} };
      if (!(key in prev.byKey)) return prev;
      const next = { ...prev.byKey };
      delete next[key];
      return { directory: prev.directory, byKey: next };
    });
    const downloadId = createDownloadId();
    const taskId = modelDownloadTaskId(downloadId);
    const cancel = () => hfCancelDownload(downloadId);
    let superseded = false;
    // A replacement can appear and disappear before the next React render.
    const unsubscribe = subscribeTasks(() => {
      const next = currentTask(taskId);
      if (next && next.cancel !== cancel) superseded = true;
    });
    const ownsTask = () => !superseded && currentTask(taskId)?.cancel === cancel;
    registerTask({ id: taskId, kind: 'model-download', downloadKind: 'update', label: modelDisplayName(path),
      filePath: path, modelsDir: current.directory, phase: 'starting', received: 0, total: status.download_bytes, interruptible: true, cancel });
    // A snapshot may carry a declared or selected title; the path label is the fallback.
    void resolveModelDisplayName(path).then(resolved => {
      if (resolved && ownsTask()) updateTask(taskId, { label: resolved });
    });
    try {
      await hfUpdateModel(path, current.directory, status.latest_revision, downloadId);
      // A committed update must refresh every catalog even if its panel left,
      // its folder changed, or its task row was dismissed/replaced meanwhile.
      invalidateModelCatalog();
      if (ownsTask()) finishTask(taskId, 'completed');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const cancelled = isIpcErrorKind(error, 'cancelled');
      if (ownsTask()) finishTask(taskId, cancelled ? 'cancelled' : 'failed', message);
      if (!cancelled && !superseded && !ownOrigin.disposed && origins.current.get(key) === ownOrigin
        && context.current.active && context.current.directoryKey === current.directoryKey) {
        setFailures(prev => ({
          directory: current.directoryKey,
          byKey: {
            ...(prev.directory === current.directoryKey ? prev.byKey : {}),
            [key]: message,
          },
        }));
      }
    } finally {
      unsubscribe();
      // Local busy state belongs to the invocation, not the task row's lifetime.
      if (!ownOrigin.disposed && origins.current.get(key) === ownOrigin) {
        origins.current.delete(key);
        setUpdatingKeys(prev => {
          if (!prev.has(key)) return prev;
          const next = new Set(prev);
          next.delete(key);
          return next;
        });
      }
    }
  };

  const updateErrorFor = useCallback((path: string) => {
    if (!eligible || failures.directory !== directoryKey) return undefined;
    return failures.byKey[modelPathIdentity(path)];
  }, [eligible, failures, directoryKey]);

  const currentLookup = eligible && lookup?.catalog === catalog && lookup.request === request ? lookup : null;
  return {
    statuses: currentLookup?.statuses ?? {},
    checking: eligible && (!currentLookup || currentLookup.checking),
    lookupError: currentLookup?.error,
    updateErrorFor,
    dismissUpdateError,
    isUpdating,
    refresh,
    update,
  };
}
