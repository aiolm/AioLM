import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as api from "../api/index";
import { IpcError, ipcErrorCode, isIpcErrorKind } from "../api/ipcError";
import { createConfigSaveQueue, type ConfigPatch, type ConfigSaveOptions } from "./configSaveQueue";
import { sameJsonValue } from "../lib/equality";
import { classifyLifecycleError, isLifecycleCancellation, lifecycleErrorMessage, nextPollDelay, shouldAutoStart, shouldPoll, withTimeout } from "../runtime/serverLifecycle";
import { cancelSessionActivity, hasPendingSessionActivityRelease, waitSessionActivityRelease } from "./sessionActivity";
import { normalizeAppConfig, normalizeConfigPatch } from "../config/storeConfig";
import { withManualOverrides } from "../config/tuning/tuningDefaults";
import { executionSettings } from "../config/executionSettings";
import { migrateProfileLibrary } from "../config/profiles/profileMigration";
import { trackInitialRead } from "../api/initialLayout";
import { storedLocale } from "../i18n/i18nCatalog";
import { notifySessionStatusChanged } from "../runtime/sessionEvents";

export interface AppStore {
  cfg: api.AppConfig | null;
  status: api.ServerStatus;
  busy: boolean;
  bootError: string | null;
  bootState: "loading" | "ready" | "native-unavailable" | "error";
  actionError: string | null;
  /** Original native error for the lifecycle action that produced actionError. */
  actionErrorCause?: unknown;
  /** Which lifecycle operation produced the current actionError. */
  actionErrorKind?: "start" | "stop" | null;
  statusPollError: string | null;
  getConfig: () => api.AppConfig | null;
  getConfigRevision: () => number;
  loadConfig: () => Promise<void>;
  refreshStatus: () => Promise<void>;
  updateConfig: (patch: ConfigPatch<api.AppConfig>, options?: ConfigSaveOptions) => Promise<api.AppConfig>;
  start: (cfgOverride?: api.AppConfig, replaceRunning?: boolean, options?: api.LaunchOptions) => Promise<string>;
  retryLastStart?: () => Promise<string>;
  /** The model of the start `retryLastStart` would run again, until a start succeeds. */
  failedStartModel?: () => string | null;
  stop: (operationId?: string) => Promise<void>;
  clearActionError: () => void;
  clearErrors: () => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isProfileRevisionConflict(error: unknown): boolean {
  return isIpcErrorKind(error, "busy");
}


const STOP_TIMEOUT_MS = 20_000;
let configurationLoads: Promise<unknown> = Promise.resolve();

function loadMigratedConfig(): Promise<api.AppConfig> {
  const load = async () => {
    const loaded = normalizeAppConfig(await api.getConfig());
    const library = migrateProfileLibrary(loaded);
    if (JSON.stringify(library) === JSON.stringify(loaded.settings_profiles)) return loaded;
    library.revision += 1;
    return normalizeAppConfig(await api.saveConfig({ ...loaded, settings_profiles: library }, undefined, loaded));
  };
  // Serialize initialization in this window; Web Locks cover other windows.
  const pending = configurationLoads.catch(() => undefined).then(() => (
    typeof navigator !== 'undefined' && navigator.locks
      ? navigator.locks.request('aiolm.settings-profiles.migration.v1', load)
      : load()
  ));
  configurationLoads = pending.catch(() => undefined);
  return pending;
}

function shallowEqual<T extends object>(left: T | undefined, right: T | undefined): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  const keys = Object.keys(left) as (keyof T)[];
  return keys.length === Object.keys(right).length && keys.every((key) => Object.is(left[key], right[key]));
}

/** IPC deserializes a fresh object on every poll, even when nothing changed. */
function sameServerStatus(left: api.ServerStatus, right: api.ServerStatus): boolean {
  const keys = Object.keys(left) as (keyof api.ServerStatus)[];
  return keys.length === Object.keys(right).length && keys.every((key) => {
    if (key === "memory") return shallowEqual(left.memory, right.memory);
    if (key === "lifecycle") return shallowEqual(left.lifecycle, right.lifecycle);
    if (key === 'execution' || key === 'engine') return sameJsonValue(left[key], right[key]);
    return Object.is(left[key], right[key]);
  });
}

export function useAppStore(options: { pollIntervalMs?: number; autoStart?: boolean } = {}): AppStore {
  const [cfg, setCfg] = useState<api.AppConfig | null>(null);
  const cfgRef = useRef<api.AppConfig | null>(null);
  const configRevisionRef = useRef(0);
  const [status, setStatus] = useState<api.ServerStatus>({ state: "stopped" });
  const statusRef = useRef(status);
  statusRef.current = status;
  const [busy, setBusy] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);
  const [bootState, setBootState] = useState<AppStore["bootState"]>("loading");
  const [actionError, setActionErrorState] = useState<string | null>(null);
  const [actionErrorCause, setActionErrorCause] = useState<unknown>(null);
  const [actionErrorKind, setActionErrorKind] = useState<"start" | "stop" | null>(null);
  const lastFailedStartConfigRef = useRef<api.AppConfig | null>(null);
  const setActionError = useCallback((message: string | null, cause?: unknown, kind?: "start" | "stop" | null) => {
    setActionErrorState(message);
    setActionErrorCause(cause ?? null);
    setActionErrorKind(message ? (kind ?? null) : null);
  }, []);
  const [statusPollError, setStatusPollError] = useState<string | null>(null);
  const saveConfigQueue = useRef<((patch: ConfigPatch<api.AppConfig>, options?: ConfigSaveOptions) => Promise<api.AppConfig>) | null>(null);
  const saveMutex = useRef<Promise<unknown>>(Promise.resolve());
  const pollInFlight = useRef(false);
  // The initial attempt exposes either data or its error; later polls refresh it.
  const initialStatusSettled = useRef(false);
  const [initialStatusLoaded, setInitialStatusLoaded] = useState(false);
  const operationInFlight = useRef(false);
  const startOperation = useRef<{ config: api.AppConfig; promise: Promise<string>; generation: number; operationId: string } | null>(null);
  const autoStartConsumedRef = useRef(false);
  const statusGeneration = useRef(0);
  const pollFailures = useRef(0);
  const pollTimer = useRef<number | null>(null);
  const pollStopped = useRef(false);
  const configLoadInFlight = useRef<Promise<void> | null>(null);

  // Local publications gate first-load auto-start; profile revisions remain independent.
  const publishConfigSnapshot = useCallback((next: api.AppConfig) => {
    cfgRef.current = next;
    configRevisionRef.current += 1;
    setCfg(next);
  }, []);

  const loadConfig = useCallback((): Promise<void> => {
    if (configLoadInFlight.current) return configLoadInFlight.current;
    if (!api.isNativeRuntimeAvailable()) {
      setBootState("native-unavailable");
      setBootError("The native desktop runtime is unavailable. Run the packaged aiolm desktop app instead of the browser preview.");
      return Promise.resolve();
    }
    const pending = loadMigratedConfig().then(normalized => {
        publishConfigSnapshot(normalized);
        setBootError(null);
        setBootState("ready");
      }).catch(error => {
        const message = errorMessage(error);
        setBootError(`Configuration could not be loaded: ${message}`);
        setBootState("error");
        throw error;
      }).finally(() => { configLoadInFlight.current = null; });
    configLoadInFlight.current = pending;
    return pending;
  }, [publishConfigSnapshot]);

  // Polls skip a hidden window; a finished load reads its outcome even then,
  // since the tray menu shows this status while the window is hidden.
  const readStatus = useCallback(async (whenHidden: boolean) => {
    if (!api.isNativeRuntimeAvailable() || pollInFlight.current || operationInFlight.current || (!whenHidden && !shouldPoll(typeof document === "undefined" ? "unknown" : document.visibilityState))) return;
    pollInFlight.current = true;
    const generation = statusGeneration.current;
    try {
      const read = () => api.serverStatus("refresh");
      const next = await (initialStatusSettled.current ? read() : trackInitialRead(read));
      if (generation === statusGeneration.current && !operationInFlight.current) {
        setStatus((current) => sameServerStatus(current, next) ? current : next);
        setStatusPollError(null);
        setInitialStatusLoaded(true);
      }
      pollFailures.current = 0;
    } catch (error) {
      pollFailures.current += 1;
      if (generation === statusGeneration.current && !operationInFlight.current) setStatusPollError(`Model status unavailable: ${errorMessage(error)}`);
    } finally {
      initialStatusSettled.current = true;
      pollInFlight.current = false;
    }
  }, []);
  const refreshStatus = useCallback(() => readStatus(false), [readStatus]);

  const saveConfigWithRecovery = useCallback(async (patch: ConfigPatch<api.AppConfig>, options?: ConfigSaveOptions) => {
    const reportFailure = (error: unknown) => setActionError(`Configuration was not saved: ${errorMessage(error)}`);
    if (!saveConfigQueue.current) {
      saveConfigQueue.current = createConfigSaveQueue(
        () => cfgRef.current,
        publishConfigSnapshot,
        (next, saveOptions, previous) => api.saveConfig(next, saveOptions?.deletionRecord, previous),
        // A busy save is reloaded and retried below, and may still succeed:
        // it is reported only once that retry has failed too.
        (error) => { if (!isProfileRevisionConflict(error)) reportFailure(error); },
      );
    }
    const save = saveConfigQueue.current;
    if (!save) throw new Error("Configuration save queue is unavailable.");
    const attempt = () => save(normalizeConfigPatch((current) => withManualOverrides(current, typeof patch === "function" ? patch(current) : patch)), options);
    try {
      const saved = await attempt();
      setActionError(null);
      return saved;
    } catch (error) {
      if (!isProfileRevisionConflict(error)) throw error;
      // Disk moved ahead (a save response was lost, or another writer committed).
      // The backend message itself prescribes reload: rebase this patch once.
      let reloaded: api.AppConfig;
      try {
        reloaded = normalizeAppConfig(await api.getConfig());
      } catch {
        reportFailure(error);
        throw error;
      }
      publishConfigSnapshot(reloaded);
      try {
        const saved = await attempt();
        setActionError(null);
        return saved;
      } catch (retryError) {
        reportFailure(retryError);
        throw retryError;
      }
    }
  }, [publishConfigSnapshot, setActionError]);

  const updateConfig = useCallback(async (patch: ConfigPatch<api.AppConfig>, options?: ConfigSaveOptions) => {
    // Serialize whole saves (not just persistence) so a conflict recovery
    // reload cannot interleave with another save reading stale state.
    const operation = saveMutex.current.catch(() => undefined).then(() => saveConfigWithRecovery(patch, options));
    saveMutex.current = operation.catch(() => undefined);
    return operation;
  }, [saveConfigWithRecovery]);

  const start = useCallback(async (cfgOverride?: api.AppConfig, replaceRunning = false, options?: api.LaunchOptions) => {
    if (!api.isNativeRuntimeAvailable()) {
      const error = new Error("Native desktop runtime is unavailable. Run the packaged aiolm desktop app instead of the browser preview.");
      setActionError(error.message);
      throw error;
    }
    if (startOperation.current && operationInFlight.current) {
      if ((!cfgOverride || cfgOverride === startOperation.current.config) && (!options?.operationId || options.operationId === startOperation.current.operationId)) return startOperation.current.promise;
      throw new Error("A different model launch is already in progress.");
    }
    const currentStatus = statusRef.current;
    // The backend reports a load as starting from its preflight on. That
    // state is this launch's own, not another operation in progress.
    const ownPendingLaunch = currentStatus.state === "starting" && Boolean(options?.operationId)
      && currentStatus.pending_operation_id === options?.operationId;
    if (operationInFlight.current || (currentStatus.state === "starting" && !ownPendingLaunch) || currentStatus.state === "stopping") throw new Error("A model operation is already in progress.");
    if (currentStatus.state === "running" && !replaceRunning) {
      if (options?.operationId) throw new Error("A model is already running. Stop or replace it before starting another model.");
      return currentStatus.url ?? "";
    }
    const current = cfgOverride ?? cfgRef.current;
    if (!current) throw new Error("Configuration is still loading.");
    // Polls pause while this load runs, so its status names the model it loads.
    const launchModel = current.active_model.trim();
    const launchExecution = executionSettings(current);
    setBusy(true); setActionError(null); setStatus({
      state: "starting",
      ...(launchModel ? { model: launchModel } : {}),
      execution: launchExecution,
    }); operationInFlight.current = true; statusGeneration.current += 1;
    const generation = statusGeneration.current;
    const operationId = options?.operationId ?? crypto.randomUUID();
    const operation = (async () => {
      try {
        // The backend owns the start deadline. A shorter UI timer would report a
        // failure while a large model is still loading; Stop cancels a hung start.
        const url = await api.startServer(current, { ...options, operationId });
        if (generation !== statusGeneration.current) throw new IpcError("cancelled", "server start cancelled");
        lastFailedStartConfigRef.current = null;
        return url;
      } catch (error) {
        if (generation !== statusGeneration.current) throw error;
        if (isLifecycleCancellation(error)) {
          lastFailedStartConfigRef.current = null;
          setStatus({ state: "stopped" });
          setActionError(null);
        } else {
          lastFailedStartConfigRef.current = current;
          const code = ipcErrorCode(error);
          const message = lifecycleErrorMessage("start", error, storedLocale(), code);
          setStatus({ state: "failed", error: message, error_code: code });
          setActionError(message, error, "start");
        }
        throw error;
      } finally {
        if (generation === statusGeneration.current) {
          operationInFlight.current = false;
          await readStatus(true);
          if (generation === statusGeneration.current) setBusy(false);
        }
        if (startOperation.current?.generation === generation) startOperation.current = null;
      }
    })();
    startOperation.current = { config: current, promise: operation, generation, operationId };
    return operation;
  }, [readStatus, setActionError]);

  const stop = useCallback(async (operationId?: string) => {
    if (!api.isNativeRuntimeAvailable()) {
      const error = new Error("Native desktop runtime is unavailable. Run the packaged desktop app instead of the browser preview.");
      setActionError(error.message); throw error;
    }
    const cancellationId = operationId ?? startOperation.current?.operationId;
    if (cancellationId) {
      const owner = startOperation.current;
      try { await api.cancelLaunch(cancellationId, 'default'); }
      catch (cause) {
        if (owner?.operationId === cancellationId && startOperation.current === owner) {
          const message = lifecycleErrorMessage("stop", cause, storedLocale(), ipcErrorCode(cause));
          setActionError(message, cause, "stop");
        }
        throw cause;
      }
      // Native cancellation is generation-scoped. An old task must not release
      // a newer local start's busy state or invalidate its readiness promise.
      if (owner?.operationId === cancellationId && startOperation.current === owner) {
        startOperation.current = null;
        statusGeneration.current += 1;
        operationInFlight.current = false;
        setBusy(false); setActionError(null);
      }
      await refreshStatus();
      return;
    }
    const previousStatus = statusRef.current;
    const cancellingStart = startOperation.current !== null || (operationInFlight.current && previousStatus.state === "starting");
    if ((operationInFlight.current && !cancellingStart) || previousStatus.state === "stopping" || (previousStatus.state === "stopped" && !cancellingStart)) return;
    startOperation.current = null;
    setBusy(true); setActionError(null); setStatus((current) => ({ ...current, state: "stopping" })); operationInFlight.current = true; statusGeneration.current += 1;
    const generation = statusGeneration.current;
    try {
      cancelSessionActivity("default");
      if (hasPendingSessionActivityRelease("default")) await waitSessionActivityRelease("default");
      await withTimeout(api.stopServer(), STOP_TIMEOUT_MS, "Model unload timed out after 20 seconds.");
      if (generation === statusGeneration.current) setStatus({ state: "stopped" });
    } catch (error) {
      if (generation !== statusGeneration.current) throw error;
      const code = ipcErrorCode(error);
      const message = lifecycleErrorMessage("stop", error, storedLocale(), code);
      const kind = classifyLifecycleError(error, code);
      if (kind === "active-response" || kind === "busy") {
        setStatus(previousStatus);
      } else {
        setStatus((current) => ({ ...current, state: "failed", error: message, error_code: code }));
      }
      setActionError(message, error, "stop");
      throw error;
    } finally {
      if (generation === statusGeneration.current) {
        operationInFlight.current = false;
        await refreshStatus();
        if (generation === statusGeneration.current) setBusy(false);
      }
    }
  }, [refreshStatus, setActionError]);

  const clearActionError = useCallback(() => setActionError(null), [setActionError]);
  const getConfig = useCallback(() => cfgRef.current, []);
  const getConfigRevision = useCallback(() => configRevisionRef.current, []);
  // Runtime failures remain authoritative diagnostics; the shell acknowledges their notice.
  const clearErrors = useCallback(() => { setBootError(null); setActionError(null); setStatusPollError(null); }, [setActionError]);

  useEffect(() => {
    void loadConfig().catch(() => undefined);
  }, [loadConfig]);

  useEffect(() => {
    if (!api.isNativeRuntimeAvailable()) return undefined;
    pollStopped.current = false;
    const schedule = () => {
      if (pollStopped.current || document.visibilityState === "hidden" || pollTimer.current !== null) return;
      const delay = nextPollDelay(options.pollIntervalMs ?? 1000, pollFailures.current);
      pollTimer.current = window.setTimeout(() => {
        pollTimer.current = null;
        if (pollStopped.current || document.visibilityState === "hidden") return;
        void refreshStatus().then(schedule);
      }, delay);
    };
    void refreshStatus(); schedule();
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        if (pollTimer.current !== null) window.clearTimeout(pollTimer.current);
        pollTimer.current = null;
        return;
      }
      void refreshStatus();
      schedule();
    };
    document.addEventListener("visibilitychange", onVisibility);
    // An accepted load is reported as starting before any poll would notice it.
    let launchListenerDisposed = false;
    let unlistenLaunch: (() => void) | undefined;
    void api.onSessionLaunchChanged(() => {
      void refreshStatus();
      notifySessionStatusChanged();
    }).then(unlisten => {
      if (launchListenerDisposed) unlisten();
      else unlistenLaunch = unlisten;
    }, () => undefined);
    return () => {
      pollStopped.current = true; if (pollTimer.current !== null) window.clearTimeout(pollTimer.current); pollTimer.current = null; document.removeEventListener("visibilitychange", onVisibility);
      launchListenerDisposed = true;
      unlistenLaunch?.();
    };
  }, [options.pollIntervalMs, refreshStatus]);

  useEffect(() => {
    if (!initialStatusLoaded || cfg?.onboarding_completed === false) return;
    if (!shouldAutoStart(Boolean(options.autoStart), status.state, busy, autoStartConsumedRef.current, configRevisionRef.current)) return;
    autoStartConsumedRef.current = true;
    void start(cfg ?? undefined).catch(() => undefined);
  }, [options.autoStart, cfg, status.state, busy, start, initialStatusLoaded]);

  const retryLastStart = useCallback(() => start(lastFailedStartConfigRef.current ?? undefined), [start]);
  const failedStartModel = useCallback(() => lastFailedStartConfigRef.current?.active_model ?? null, []);

  return useMemo(() => ({
    cfg, status, busy, bootError, bootState, actionError, actionErrorCause, actionErrorKind, statusPollError,
    getConfig, getConfigRevision, loadConfig, refreshStatus, updateConfig, start, retryLastStart, failedStartModel, stop, clearActionError, clearErrors,
  }), [
    cfg, status, busy, bootError, bootState, actionError, actionErrorCause, actionErrorKind, statusPollError,
    getConfig, getConfigRevision, loadConfig, refreshStatus, updateConfig, start, retryLastStart, failedStartModel, stop, clearActionError, clearErrors,
  ]);
}
