import { createElement, useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import * as api from "../../shared/api/index";
import { ipcErrorCode } from "../../shared/api/ipcError";
import { runtimeCatalogSnapshot, subscribeRuntimeCatalog } from '../../shared/api/providers';
import { shouldConfirmDestructive } from "../../shared/config/preferences";
import { useFlashMessage } from "../../shared/hooks/useFlashMessage";
import { useSessionPolling } from '../../shared/hooks/useSessionPolling';
import { executionText } from '../../shared/i18n/executionI18n';
import { useI18n } from "../../shared/i18n/i18n";
import { memorySourceText, statusDisplayCopy } from '../../shared/i18n/statusDisplayCopy';
import { formatModelLabel, modelPathIdentity, normalizeDisplayPath, normalizeDisplayText } from "../../shared/lib/displayPaths";
import { isLifecycleCancellation, isServerBusy } from "../../shared/lib/serverLifecycle";
import { formatMebibytes } from '../../shared/lib/units';
import { loadedModelPath } from '../../shared/runtime/loadedModel';
import { startModelScan } from '../../shared/runtime/modelScan';
import { runSetupGaps } from '../../shared/runtime/runReadiness';
import type { AppStore } from "../../shared/state/store";
import { getTaskSnapshot } from "../../shared/state/taskRegistry";
import { projectorChangeAllowed } from "../../shared/runtime/visionState";
import { useModelSettings } from '../model-settings/ModelSettingsProvider';
import { invalidateModelCatalog, MODEL_CATALOG_CHANGED } from '../model-settings/useModelCatalog';
import { forgetExecution } from '../../shared/state/modelExecutionState';
import { ModelDeletionNotice } from './ModelDeletionNotice';
import { deletionRefusal, modelDeletionCopy } from './modelDeletionCopy';
import { deletionPlanDivergesFromConfig, hasReferences, hasSelection, referenceCleanup, releaseSelection, restoreSelection, type SelectionRelease } from './modelDeletionRelease';
import type { ModelSortOrder } from './modelSortCopy';
import { modelUpdatesCopy } from './modelUpdatesCopy';
import { isCurrentScan, nextScanGeneration } from "./scanGeneration";
import { useModelUpdates, type ModelUpdateCatalog } from './useModelUpdates';

/** Collect string path values nested inside provider_options objects/arrays. */
function collectProviderOptionStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) out.push(trimmed);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectProviderOptionStrings(item, out);
    return;
  }
  if (value && typeof value === 'object') {
    for (const entry of Object.values(value)) collectProviderOptionStrings(entry, out);
  }
}

function statusResourcePaths(status: api.ServerStatus | api.SessionStatus): string[] {
  const paths: string[] = [];
  const push = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (trimmed) paths.push(trimmed);
  };
  push(loadedModelPath(status));
  push(status.model);
  push(status.mmproj);
  if ('draft_model' in status) push(status.draft_model);
  push(status.execution?.mmproj);
  push(status.execution?.spec_draft_model);
  for (const adapter of status.execution?.lora_adapters ?? []) {
    if (adapter.enabled) push(adapter.path);
  }
  if (status.execution?.provider_options) {
    for (const options of Object.values(status.execution.provider_options)) {
      collectProviderOptionStrings(options, paths);
    }
  }
  return paths;
}

/** A running benchmark owns the backend operation gate, which rejects deletion. */
const benchmarkActive = () => getTaskSnapshot().some(task => task.kind === 'benchmark' && (task.state === 'running' || task.state === 'cancelling'));

export type ModelsPanelProps = { store: AppStore; onSelectModel?: (model: api.GgufModel) => Promise<void>; onDiscoverModels?: () => void; onModels?: (models: api.GgufModel[]) => void; compact?: boolean; active?: boolean; sessions?: api.SessionStatus[]; sessionsReady?: boolean; children?: ReactNode };

export function useModelsController({ store, onSelectModel, onModels, active = true, sessions: providedSessions, sessionsReady: providedSessionsReady = false }: ModelsPanelProps) {
  const { t, locale } = useI18n();
  useSyncExternalStore(subscribeRuntimeCatalog, runtimeCatalogSnapshot, runtimeCatalogSnapshot);
  const copy = executionText[locale];

  const cfg = store.cfg;
  const selectedProvider = api.providerOf(cfg ?? {});
  const selectedRuntime = cfg?.active_runtime ?? '';
  const [models, setModels] = useState<api.GgufModel[] | null>(null);
  const [updateCatalog, setUpdateCatalog] = useState<ModelUpdateCatalog | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [scanTruncated, setScanTruncated] = useState(false);
  const [modelQuery, setModelQuery] = useState("");
  const [modelSort, setModelSort] = useState<ModelSortOrder>('default');
  const modelFilterInput = useRef<HTMLInputElement>(null);
  const [providerFilter, setProviderFilter] = useState<api.ProviderId | 'all'>('all');
  const [dirDraft, setDirDraft] = useState<string | null>(null);
  const dir = dirDraft ?? cfg?.models_dir?.trim() ?? "";
  const [folderSaved, setFolderSaved] = useState(false);
  const [folderAction, setFolderAction] = useState<'idle' | 'choosing' | 'saving'>('idle');
  const folderInFlight = useRef(false);
  const [folderError, setFolderError] = useState<string | null>(null);
  const [scanRequest, setScanRequest] = useState(0);
  const [showVision, setShowVision] = useState(false);
  const [flash, notify, dismissFlash] = useFlashMessage();
  const [pendingConfirm, setPendingConfirm] = useState<{ title: string; description: ReactNode; confirmLabel: string; confirmIcon?: string; onConfirm: () => void } | null>(null);
  const pendingDeletions = useRef(new Set<string>());
  const scanTimer = useRef<number | null>(null);
  const scanGeneration = useRef(0);
  const pendingScan = useRef<ReturnType<typeof startModelScan> | null>(null);
  const requestedScanDirRef = useRef("");
  const performedScanRef = useRef<{ request: number; scan: () => Promise<void> } | null>(null);
  const [ownSessions, setSessions] = useState<api.SessionStatus[]>([]);
  const [ownSessionsReady, setOwnSessionsReady] = useState(false);
  const sessions = providedSessions ?? ownSessions;
  const modelSettings = useModelSettings();
  const updatesCopy = modelUpdatesCopy[locale];
  const sessionsReady = providedSessions ? providedSessionsReady : ownSessionsReady;

  const usageByPath = new Map<string, 'running' | 'transitioning'>();
  const inUseByPath = new Map<string, 'running' | 'transitioning'>();
  for (const status of [store.status, ...sessions.filter(session => session.id !== 'default')]) {
    const path = loadedModelPath(status);
    if (!path || !isServerBusy(status.state)) continue;
    const key = modelPathIdentity(path);
    if (status.state === 'running' || !usageByPath.has(key)) {
      usageByPath.set(key, status.state === 'running' ? 'running' : 'transitioning');
    }
  }
  for (const status of [store.status, ...sessions]) {
    if (!isServerBusy(status.state)) continue;
    const level: 'running' | 'transitioning' = status.state === 'running' ? 'running' : 'transitioning';
    for (const path of statusResourcePaths(status)) {
      const key = modelPathIdentity(path);
      if (level === 'running' || !inUseByPath.has(key)) {
        inUseByPath.set(key, level);
      }
    }
  }
  const pathInUse = (path: string, isSnapshot = false): 'running' | 'transitioning' | undefined => {
    const key = modelPathIdentity(path);
    let usage = inUseByPath.get(key);
    if (!isSnapshot || usage === 'running') return usage;
    const prefix = `${key}/`;
    for (const [usedKey, level] of inUseByPath) {
      if (usedKey === key || usedKey.startsWith(prefix)) {
        if (level === 'running') return 'running';
        usage ??= level;
      }
    }
    return usage;
  };
  const modelUsage = (model: api.GgufModel) => {
    let usage = usageByPath.get(modelPathIdentity(model.path));
    if (usage === 'running') return usage;
    for (const path of model.shards?.files ?? []) {
      const shard = usageByPath.get(modelPathIdentity(path));
      if (shard === 'running') return shard;
      usage ??= shard;
    }
    return usage;
  };
  const modelInUse = (model: api.GgufModel): 'running' | 'transitioning' | undefined => {
    const isSnapshot = !!model.artifact && model.artifact.format !== 'gguf';
    let usage = pathInUse(model.path, isSnapshot);
    if (usage === 'running') return usage;
    for (const path of model.shards?.files ?? []) {
      const shard = pathInUse(path, false);
      if (shard === 'running') return shard;
      usage ??= shard;
    }
    return usage;
  };

  const modelsByKey = new Map<string, api.GgufModel>();
  for (const model of models ?? []) {
    modelsByKey.set(modelPathIdentity(model.path), model);
  }
  const isUpdatePathBlocked = (path: string) => {
    if (store.busy || scanning || folderAction !== 'idle' || !sessionsReady) return true;
    const matched = modelsByKey.get(modelPathIdentity(path));
    return matched ? !!modelInUse(matched) : !!pathInUse(path);
  };
  const modelUpdates = useModelUpdates({ active, directory: dir, catalog: updateCatalog, isBlocked: isUpdatePathBlocked });
  const updateBlockedFor = (model: api.GgufModel) =>
    store.busy || scanning || folderAction !== 'idle' || !sessionsReady || !!modelInUse(model) || modelUpdates.isUpdating(model.path);

  useEffect(() => {
    if (!active) setOwnSessionsReady(false);
  }, [active]);

  useSessionPolling({
    active: active && !providedSessions && api.isNativeRuntimeAvailable(),
    details: true,
    onData: data => { setSessions(data); setOwnSessionsReady(true); },
    onError: () => setOwnSessionsReady(false),
  });

  const scan = useCallback(async () => {
    pendingScan.current?.cancel();
    pendingScan.current = null;
    const generation = nextScanGeneration(scanGeneration.current);
    scanGeneration.current = generation;
    setUpdateCatalog(null);
    if (!dir.trim()) {
      setScanError(t("ui.modelsSetDirFirst"));
      setModels(null);
      setScanTruncated(false);
      setScanning(false);
      return;
    }
    setScanning(true);
    setScanError(null);
    try {
      const job = startModelScan(dir, selectedProvider !== 'llama.cpp' && selectedRuntime ? { provider: selectedProvider, runtime: selectedRuntime } : undefined);
      pendingScan.current = job;
      const result = await job.result;
      if (!isCurrentScan(generation, scanGeneration.current)) return;
      setModels(result.models);
      onModels?.(result.models);
      setScanTruncated(result.truncated);
      setUpdateCatalog({ directory: dir, paths: result.models.map(model => model.path) });
    } catch (error) {
      if (!isCurrentScan(generation, scanGeneration.current)) return;
      setScanError(error instanceof Error ? error.message : String(error));
    } finally {
      if (isCurrentScan(generation, scanGeneration.current)) {
        pendingScan.current = null;
        setScanning(false);
      }
    }
  }, [dir, t, onModels, selectedProvider, selectedRuntime]);

  const cancelScan = useCallback(() => {
    scanGeneration.current = nextScanGeneration(scanGeneration.current);
    setUpdateCatalog(null);
    if (scanTimer.current !== null) {
      window.clearTimeout(scanTimer.current);
      scanTimer.current = null;
    }
    pendingScan.current?.cancel();
    pendingScan.current = null;
    setScanning(false);
    setScanError(null);
  }, []);

  useEffect(() => {
    if (!active && (pendingScan.current !== null || scanTimer.current !== null)) {
      performedScanRef.current = null;
      cancelScan();
    }
    return () => {
      const hadPending = pendingScan.current !== null || scanTimer.current !== null;
      if (hadPending) {
        performedScanRef.current = null;
      }
      if (scanTimer.current !== null) {
        window.clearTimeout(scanTimer.current);
        scanTimer.current = null;
      }
      scanGeneration.current = nextScanGeneration(scanGeneration.current);
      pendingScan.current?.cancel();
      pendingScan.current = null;
      if (hadPending) setScanning(false);
    };
  }, [active, cancelScan]);

  useEffect(() => {
    const refresh = () => setScanRequest(value => value + 1);
    window.addEventListener(MODEL_CATALOG_CHANGED, refresh);
    return () => window.removeEventListener(MODEL_CATALOG_CHANGED, refresh);
  }, []);

  useEffect(() => {
    if (folderInFlight.current) return;
    const nextDir = cfg?.models_dir?.trim() ?? "";
    if (!nextDir || requestedScanDirRef.current === nextDir) return;
    requestedScanDirRef.current = nextDir;
    setScanRequest((current) => current + 1);
  }, [cfg?.models_dir, folderAction]);

  useEffect(() => {
    if (!active) return;
    if (scanRequest <= 0 || folderAction !== 'idle') return;
    // Releasing a picker/save guard resumes pending scans, not a completed scan.
    if (performedScanRef.current?.request === scanRequest && performedScanRef.current.scan === scan) return;
    if (scanTimer.current !== null) {
      window.clearTimeout(scanTimer.current);
      scanTimer.current = null;
    }
    performedScanRef.current = { request: scanRequest, scan };
    void scan();
  }, [active, scanRequest, scan, folderAction]);

  const normalizedQuery = modelQuery.trim().toLowerCase();
  const matchingModels = (models ?? []).filter((model) => {
    if (providerFilter !== 'all' && !api.modelCompatibleForLibrary(model, providerFilter)) return false;
    if (!normalizedQuery) return true;
    return `${model.name} ${normalizeDisplayPath(model.path)}`.toLowerCase().includes(normalizedQuery);
  });
  const filteredVisible = showVision ? matchingModels : matchingModels.filter(model => !model.is_vision);
  const onlyHiddenVision = filteredVisible.length === 0 && !showVision && matchingModels.length > 0;
  const hasModelFilters = normalizedQuery.length > 0 || providerFilter !== 'all';
  const clearModelFilters = () => {
    setModelQuery('');
    setProviderFilter('all');
    modelFilterInput.current?.focus();
  };
  const liveModel = loadedModelPath(store.status);
  const serverRunning = isServerBusy(store.status.state);
  const statusCopy = statusDisplayCopy[locale];
  const memory = store.status.memory;
  const memoryLine = memory ? memory.source === 'unknown' ? statusCopy.memoryUnavailable
    : t('ui.modelsMemoryLine', { total: formatMebibytes(memory.total_mb), model: formatMebibytes(memory.model_mb), kv: formatMebibytes(memory.kv_mb), source: memorySourceText(memory.source, locale) }) : undefined;
  const lifecycle = store.status.lifecycle;
  const lifecycleLine = lifecycle ? t('ui.modelsSlotsLine', {
    parallel: lifecycle.parallel || statusCopy.automatic,
    sleep: lifecycle.sleep_idle_seconds < 0 ? statusCopy.off : `${lifecycle.sleep_idle_seconds} s`,
    idle: lifecycle.idle_seconds ?? store.status.idle_seconds ?? 0,
    requests: lifecycle.active_requests ?? store.status.active_requests ?? 0,
  }) : undefined;
  // Starting a row applies its own model, so the only setup a row can be
  // missing is the runtime — and without one the launch fails in the backend.
  // Say so here and disable the rows rather than letting each click fail.
  const runtimeGap = !!cfg && runSetupGaps({ activeModel: cfg.active_model, activeProvider: cfg.active_provider, activeRuntime: cfg.active_runtime, activeBackend: cfg.active_backend, activeBuild: cfg.active_build }).includes('runtime');
  const visible = modelSort === 'default' ? filteredVisible : [...filteredVisible].sort((left, right) => {
    if (modelSort === 'loaded') {
      const rank = (model: api.GgufModel) => {
        const usage = modelUsage(model);
        return usage === 'running' ? 2 : usage === 'transitioning' ? 1 : 0;
      };
      const diff = rank(right) - rank(left);
      if (diff !== 0) return diff;
      return normalizeDisplayText(left.name).localeCompare(normalizeDisplayText(right.name));
    }
    if (modelSort === 'name') {
      return normalizeDisplayText(left.name).localeCompare(normalizeDisplayText(right.name));
    }
    if (modelSort === 'size-desc') {
      return (right.size_mb ?? 0) - (left.size_mb ?? 0);
    }
    return (left.size_mb ?? 0) - (right.size_mb ?? 0);
  });

  const selectModel = async (model: api.GgufModel) => {
    if (modelUpdates.isUpdating(model.path) || model.shards?.missing.length) return;
    try {
      if (onSelectModel) { await onSelectModel(model); return; }
      await store.updateConfig({ active_model: model.path });
      // 모델 선택은 저장/서버 시작 알림을 표시하지 않는다.
    } catch (error) {
      notify(`${t("panel.saveFailed")}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const setProjector = async (model: api.GgufModel) => {
    if (modelUpdates.isUpdating(model.path) || model.shards?.missing.length) return;
    if (!projectorChangeAllowed(store.status.state)) {
      notify(t("ui.stopBeforeProjector"));
      return;
    }
    try {
      await store.updateConfig({ mmproj: model.path });
      // 프로젝터 선택도 선택 상태 변경이므로 성공 알림을 표시하지 않는다.
    } catch (error) {
      notify(`${t("panel.saveFailed")}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const browse = async () => {
    if (folderInFlight.current) return;
    folderInFlight.current = true;
    setDirDraft(dir);
    setFolderAction('choosing');
    setFolderError(null);
    setFolderSaved(false);
    let saving = false;
    try {
      const chosen = await api.pickModelsDir();
      if (!chosen?.trim()) return;
      saving = true;
      setFolderAction('saving');
      const saved = await store.updateConfig({ models_dir: chosen });
      const savedDir = saved.models_dir.trim();
      setDirDraft(savedDir);
      requestedScanDirRef.current = savedDir;
      setScanRequest((current) => current + 1);
      setFolderSaved(true);
    } catch (error) {
      setFolderError(`${t(saving ? "panel.saveFailed" : "panel.browseFailed")}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      folderInFlight.current = false;
      setDirDraft(null);
      setFolderAction('idle');
    }
  };

  const performSelectAndStart = async (model: api.GgufModel) => {
    const switching = serverRunning && liveModel !== model.path;
    try {
      const next = await store.updateConfig({ active_model: model.path });
      // Backend preflight completes before replacing the running process.
      await store.start(next, switching);
      notify(switching ? `${t("panel.restartServer")}: ${formatModelLabel(model.name)}` : `${t("panel.serverStarted")}: ${formatModelLabel(model.name)}`);
    } catch (error) {
      notify(isLifecycleCancellation(error) ? t("ui.taskCancelled") : `${t("panel.startFailed")}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const selectAndStart = async (model: api.GgufModel) => {
    if (modelUpdates.isUpdating(model.path) || model.shards?.missing.length) return;
    const switching = serverRunning && liveModel !== model.path;
    if (switching && shouldConfirmDestructive()) {
      setPendingConfirm({
        title: t("panel.restartSwitchQuestion"),
        description: t("ui.switchModelBody", { name: formatModelLabel(model.name) }),
        confirmLabel: t("panel.restartSwitch"),
        confirmIcon: "open",
        onConfirm: () => { setPendingConfirm(null); void performSelectAndStart(model); },
      });
      return;
    }
    await performSelectAndStart(model);
  };

  const copyPath = async (path: string) => {
    try {
      await navigator.clipboard.writeText(normalizeDisplayPath(path));
      notify(t("ui.modelPathCopied"));
    } catch (error) {
      notify(`${t("panel.copyFailed")}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const removeModel = async (model: api.GgufModel) => {
    if (modelUpdates.isUpdating(model.path)) {
      notify(updatesCopy.updatingDelete);
      return;
    }
    if (modelInUse(model)) {
      notify(t("ui.stopBeforeDelete"));
      return;
    }
    if (benchmarkActive()) {
      notify(t("ui.stopBenchmarkBeforeDelete"));
      return;
    }
    const deletionCopy = modelDeletionCopy[locale];
    const refusal = (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      return message === 'stop the server before deleting a model' ? t("ui.stopBeforeDelete") : deletionRefusal(message, locale);
    };
    // The backend reports what the saved settings still point at, judged by
    // its own path rules, and refuses here what releasing them cannot fix.
    let plan: api.ModelDeletionPlan;
    try {
      plan = await api.modelDeletionPlan(model.path, model.shards?.files);
    } catch (error) {
      notify(`${t("ui.deleteFailed")}: ${refusal(error)}`);
      return;
    }
    const beforeConfirm = store.getConfig();
    if (beforeConfirm && deletionPlanDivergesFromConfig(beforeConfirm, plan)) {
      await store.loadConfig().catch(() => undefined);
    }
    const remove = async () => {
      setPendingConfirm(null);
      // A benchmark may have started while the confirmation was open.
      if (benchmarkActive()) {
        notify(t("ui.stopBenchmarkBeforeDelete"));
        return;
      }
      if (pendingDeletions.current.has(model.path)) return;
      pendingDeletions.current.add(model.path);
      const released: { value?: SelectionRelease } = {};
      try {
        // The record comes first. The release save adds what it changes under
        // the backend's settings lock before it writes, so at any exit the
        // release is either recorded or not saved. A record is dropped only
        // once the settings change it stands for is saved; one that stays is
        // settled on the next start, including after a failed release save.
        const journal = await api.beginModelDeletion(model.path, model.shards?.files, plan);
        const finish = () => api.finishModelDeletion(journal).catch(() => undefined);
        // The release goes through the same save queue as every other edit and
        // finishes before the deletion starts, so no queued save can bring the
        // old paths back. A selection saved again meanwhile is refused below.
        if (hasSelection(plan)) {
          await store.updateConfig(current => {
            released.value = releaseSelection(current, plan);
            return released.value.patch;
          }, { deletionRecord: journal });
        }
        const release = released.value;
        /** Put back what the release saved, keeping any value chosen since; true once nothing is left to undo. */
        const undoRelease = async () => {
          if (!release || Object.keys(release.previous).length === 0) return true;
          return store.updateConfig(latest => restoreSelection(latest, release), { skipProfileSync: true, skipWhenEmpty: true }).then(() => true, () => false);
        };
        try {
          await api.deleteModel(model.path, model.shards?.files, journal);
        } catch (error) {
          // Nothing was removed unless the backend says so: keep the old selection.
          if (ipcErrorCode(error) === 'deletion_incomplete' || await undoRelease()) await finish();
          throw error;
        }
        forgetExecution(model.path);
        notify(t("ui.deletedModelNamed", { name: formatModelLabel(model.name) }));
        const deleted = model.shards?.files ?? [model.path];
        try {
          await store.updateConfig(latest => referenceCleanup(latest, plan, deleted), { skipWhenEmpty: true });
          await finish();
        } catch (error) {
          notify(deletionCopy.cleanupFailed.replace('{error}', error instanceof Error ? error.message : String(error)));
        }
      } catch (error) {
        notify(`${t("ui.deleteFailed")}: ${refusal(error)}`);
      } finally {
        pendingDeletions.current.delete(model.path);
        invalidateModelCatalog();
      }
    };
    if (hasSelection(plan) || hasReferences(plan)) {
      // Changing saved settings is always confirmed, even with confirmations off.
      const current = store.getConfig();
      setPendingConfirm({
        title: hasSelection(plan) ? deletionCopy.confirmTitle : deletionCopy.referencesTitle,
        description: createElement(ModelDeletionNotice, {
          name: formatModelLabel(model.name), plan, locale,
          speculativeType: current ? releaseSelection(current, plan).previous.spec_type : undefined,
        }),
        confirmLabel: hasSelection(plan) ? deletionCopy.confirmLabel : t("ui.deleteModelAction"),
        confirmIcon: "delete",
        onConfirm: () => void remove(),
      });
      return;
    }
    if (!shouldConfirmDestructive()) { void remove(); return; }
    setPendingConfirm({
      title: t("ui.deleteModelTitle"),
      description: model.shards ? t("ui.deleteSplitModelBody", { name: formatModelLabel(model.name), count: model.shards.files.length }) : t("ui.deleteModelBody", { name: formatModelLabel(model.name) }),
      confirmLabel: t("ui.deleteModelAction"),
      confirmIcon: "delete",
      onConfirm: () => void remove(),
    });
  };
  return { t, locale, copy, cfg, models, updateCatalog, scanning, scanError, scanTruncated, modelQuery, setModelQuery, modelSort, setModelSort, modelFilterInput, providerFilter, setProviderFilter, dir, folderSaved, setFolderSaved, folderAction, folderError, setFolderError, setScanRequest, showVision, setShowVision, flash, notify, dismissFlash, pendingConfirm, setPendingConfirm, updatesCopy, sessionsReady, updateBlockedFor, modelUpdates, cancelScan, visible, onlyHiddenVision, hasModelFilters, clearModelFilters, liveModel, serverRunning, memoryLine, lifecycle, lifecycleLine, runtimeGap, modelUsage, modelInUse, selectModel, setProjector, browse, selectAndStart, copyPath, removeModel, modelSettings };
}
