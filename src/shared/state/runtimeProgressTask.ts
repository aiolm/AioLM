import { useEffect } from "react";
import * as api from "../api/index";
import { appendDownloadSample, estimateDownloadSpeed, type DownloadSample } from "../lib/transfer";
import { isRuntimeDownloadPhase } from "../runtime/runtimeUtils";
import { getTaskSnapshot, updateTask } from "./taskRegistry";

export const RUNTIME_OPERATION_TASK_ID = "runtime-operation";

type RuntimeProgressListener = (progress: api.DownloadProgress) => void;

const localListeners = new Set<RuntimeProgressListener>();
let activeHandles = 0;
let subscriptionGen = 0;
let unlistenFn: (() => void) | null = null;
let samples: DownloadSample[] = [];
let sampleStreamKey = "";

export function resetRuntimeProgressSamples(): void {
  samples = [];
  sampleStreamKey = "";
}

function handleRuntimeProgress(progress: api.DownloadProgress): void {
  for (const listener of [...localListeners]) {
    listener(progress);
  }
  const isDownloadPhase = isRuntimeDownloadPhase(progress.phase);
  const isBundleBytes =
    (progress.backend === "import" || progress.backend === "export") &&
    (progress.phase === "packaging" || progress.phase === "extracting" || progress.phase === "verified") &&
    progress.total > 0;
  const streamKey = `${progress.backend}:${progress.build}:${progress.phase}`;
  if (isDownloadPhase && (progress.received > 0 || progress.total > 0)) {
    const baseSamples = streamKey === sampleStreamKey ? samples : [];
    samples = appendDownloadSample(baseSamples, progress.received, Date.now());
    sampleStreamKey = streamKey;
  } else {
    samples = [];
    sampleStreamKey = "";
  }
  const currentTask = getTaskSnapshot().find((task) => task.id === RUNTIME_OPERATION_TASK_ID);
  const estimatedSpeed = isDownloadPhase ? estimateDownloadSpeed(samples) : null;
  const speedBps = isDownloadPhase
    ? (estimatedSpeed ?? (currentTask?.phase === progress.phase ? currentTask.speedBps : undefined))
    : undefined;
  updateTask(RUNTIME_OPERATION_TASK_ID, {
    phase: progress.phase,
    received: isDownloadPhase || isBundleBytes ? progress.received : undefined,
    total: isDownloadPhase || isBundleBytes ? progress.total : undefined,
    speedBps,
  });
}

function startNativeListener(): void {
  if (typeof api.onRuntimeProgress !== "function") return;
  const generation = ++subscriptionGen;
  try {
    const pending = api.onRuntimeProgress((progress) => {
      if (generation !== subscriptionGen) return;
      handleRuntimeProgress(progress);
    });
    void Promise.resolve(pending)
      .then((unlisten) => {
        if (typeof unlisten !== "function") return;
        if (generation !== subscriptionGen) unlisten();
        else unlistenFn = unlisten;
      })
      .catch(() => {
        // Browser preview does not expose native runtime progress events.
      });
  } catch {
    // Ignore mock or non-native errors when binding runtime progress events.
  }
}

function stopNativeListener(): void {
  subscriptionGen += 1;
  unlistenFn?.();
  unlistenFn = null;
  resetRuntimeProgressSamples();
}

/**
 * Subscribe to the shared native runtime-progress stream with ref-counting so
 * background runtime downloads (e.g. resumed from Downloads Center before the
 * Runtimes panel mounts) update `runtime-operation` without opening duplicate
 * listeners when AppShell and RuntimesPanel are both mounted.
 */
export function subscribeRuntimeProgress(listener?: RuntimeProgressListener): () => void {
  if (listener) localListeners.add(listener);
  activeHandles += 1;
  if (activeHandles === 1) startNativeListener();
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    if (listener) localListeners.delete(listener);
    activeHandles = Math.max(0, activeHandles - 1);
    if (activeHandles === 0) stopNativeListener();
  };
}

/** Keep the shared runtime-progress task updater alive for the mounted shell. */
export function useRuntimeProgressTask(): void {
  useEffect(() => subscribeRuntimeProgress(), []);
}
