import { useSyncExternalStore } from "react";
import * as api from "../api/index";
import { isIpcErrorKind } from "../api/ipcError";
import type { PendingRuntimeDownload } from "../api/types";
import type { Locale } from "../i18n/i18nCatalog";
import { formatRuntimeError } from "../runtime/runtimeErrorText";
import { notifyRuntimeInventoryChanged } from "../runtime/runtimeInventoryEvents";
import {
  finishTask,
  getTaskSnapshot,
  registerTask,
} from "./taskRegistry";
import {
  RUNTIME_OPERATION_TASK_ID,
  resetRuntimeProgressSamples,
  subscribeRuntimeProgress,
} from "./runtimeProgressTask";

/** One shared task row for engine work, mirroring the Runtimes panel's id so a
 * resume started from the download center is the same operation the panel
 * would have started: its progress events, busy gates and cancellation all
 * bind to this id. */
export const RUNTIME_DOWNLOAD_TASK_ID = RUNTIME_OPERATION_TASK_ID;

interface RuntimePendingSnapshot {
  entries: PendingRuntimeDownload[];
  resumingIds: ReadonlySet<string>;
  discardingIds: ReadonlySet<string>;
  refreshing: boolean;
  error: string | null;
}

let entries: PendingRuntimeDownload[] = [];
let resumingIds = new Set<string>();
let discardingIds = new Set<string>();
let pendingError: string | null = null;
let inFlightRefresh: Promise<void> | null = null;
let snapshot: RuntimePendingSnapshot = {
  entries,
  resumingIds,
  discardingIds,
  refreshing: false,
  error: pendingError,
};
const listeners = new Set<() => void>();
const activeProgressUnsubscribes = new Set<() => void>();

function publish() {
  snapshot = {
    entries,
    resumingIds: new Set(resumingIds),
    discardingIds: new Set(discardingIds),
    refreshing: inFlightRefresh !== null,
    error: pendingError,
  };
  for (const listener of listeners) listener();
}

/** Whether a paused engine entry is already being downloaded by a live task,
 * so the paused row hides while the same install is running. */
export function findActiveDownloadForRuntimePending(
  entry: PendingRuntimeDownload,
  tasks = getTaskSnapshot(),
): boolean {
  return tasks.some((task) => {
    if (task.id !== RUNTIME_DOWNLOAD_TASK_ID) return false;
    if (task.state !== "running" && task.state !== "cancelling") return false;
    return (
      task.runtimeRef?.backend === entry.backend &&
      task.runtimeRef?.build === entry.build
    );
  });
}

export function refreshRuntimePendingDownloads(): Promise<void> {
  if (inFlightRefresh) return inFlightRefresh;
  const promise = (async () => {
    try {
      const next = await api.rtPendingDownloads();
      entries = next;
    } catch {
      // Browser preview and transient reads keep the current list.
    }
  })().finally(() => {
    if (inFlightRefresh === promise) inFlightRefresh = null;
    publish();
  });
  inFlightRefresh = promise;
  publish();
  return promise;
}

export interface ResumeRuntimeOptions {
  /** Display name for the registered task; the caller localizes it. */
  label: string;
  locale?: Locale;
}

/**
 * Continue an interrupted engine download. Cancelling again keeps the bytes
 * (pause semantics, like a model download); finishing clears the pending
 * entry in the backend and republishes the installed-runtime inventory.
 */
export async function resumeRuntimeDownload(
  entry: PendingRuntimeDownload,
  options: ResumeRuntimeOptions,
): Promise<void> {
  if (resumingIds.has(entry.id) || discardingIds.has(entry.id)) return;
  if (
    getTaskSnapshot().some(
      (task) =>
        task.id === RUNTIME_DOWNLOAD_TASK_ID &&
        (task.state === "running" || task.state === "cancelling"),
    )
  ) {
    return;
  }
  const prResumable = entry.kind === "pr" && entry.source && entry.commit;
  if (entry.kind === "pr" && !prResumable) return;
  resumingIds.add(entry.id);
  pendingError = null;
  publish();

  // Same ownership token as the panel's actions: a late answer from this run
  // must not finish a newer operation registered under the shared id.
  resetRuntimeProgressSamples();
  const unsubscribeProgress = subscribeRuntimeProgress();
  activeProgressUnsubscribes.add(unsubscribeProgress);
  const cancel = () => api.rtCancel();
  registerTask({
    id: RUNTIME_DOWNLOAD_TASK_ID,
    kind: "runtime",
    downloadKind: "runtime",
    notifyOnComplete: "download",
    label: options.label,
    phase: "preparing",
    interruptible: true,
    pausable: true,
    runtimeRef: { backend: entry.backend, build: entry.build },
    cancel,
  });

  try {
    if (entry.kind === "pr") {
      await api.rtInstallPr(entry.backend, entry.source as string, entry.commit as string);
    } else {
      await api.rtInstall(entry.backend, entry.build);
    }
    if (getTaskSnapshot().find((task) => task.id === RUNTIME_DOWNLOAD_TASK_ID)?.cancel === cancel) {
      finishTask(RUNTIME_DOWNLOAD_TASK_ID, "completed");
    }
    notifyRuntimeInventoryChanged();
  } catch (error) {
    const owns =
      getTaskSnapshot().find((task) => task.id === RUNTIME_DOWNLOAD_TASK_ID)?.cancel === cancel;
    if (owns) {
      if (isIpcErrorKind(error, "cancelled")) {
        finishTask(RUNTIME_DOWNLOAD_TASK_ID, "cancelled");
      } else {
        const message = formatRuntimeError(options.locale ?? "en", error);
        finishTask(RUNTIME_DOWNLOAD_TASK_ID, "failed", message);
        pendingError = message;
      }
    }
  } finally {
    activeProgressUnsubscribes.delete(unsubscribeProgress);
    unsubscribeProgress();
    resumingIds.delete(entry.id);
    publish();
    await refreshRuntimePendingDownloads();
  }
}

export async function discardRuntimeDownload(id: string): Promise<void> {
  if (discardingIds.has(id) || resumingIds.has(id)) return;
  const target = entries.find((entry) => entry.id === id);
  if (target && findActiveDownloadForRuntimePending(target)) return;
  discardingIds.add(id);
  pendingError = null;
  publish();
  try {
    await api.rtDiscardPendingDownload(id);
    entries = entries.filter((entry) => entry.id !== id);
  } catch (error) {
    pendingError = error instanceof Error ? error.message : String(error);
  } finally {
    discardingIds.delete(id);
    publish();
    await refreshRuntimePendingDownloads();
  }
}

/** Drop the paused row of an install that another surface already finished. */
export function forgetRuntimePending(id: string): void {
  const next = entries.filter((entry) => entry.id !== id);
  if (next.length === entries.length) return;
  entries = next;
  publish();
}

export function clearRuntimePendingError(): void {
  if (pendingError === null) return;
  pendingError = null;
  publish();
}

export function getRuntimePendingSnapshot(): RuntimePendingSnapshot {
  return snapshot;
}

export function subscribeRuntimePending(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useRuntimePendingStore(): RuntimePendingSnapshot {
  return useSyncExternalStore(subscribeRuntimePending, getRuntimePendingSnapshot, getRuntimePendingSnapshot);
}

/** Test seam: reset the store between cases. */
export function resetRuntimePendingStoreForTests(): void {
  for (const unsubscribe of [...activeProgressUnsubscribes]) {
    activeProgressUnsubscribes.delete(unsubscribe);
    unsubscribe();
  }
  entries = [];
  resumingIds = new Set();
  discardingIds = new Set();
  pendingError = null;
  if (inFlightRefresh) {
    // Let the in-flight read settle on its own; it publishes into a snapshot
    // nobody watches once the next test has reset again.
    inFlightRefresh = null;
  }
  publish();
}
