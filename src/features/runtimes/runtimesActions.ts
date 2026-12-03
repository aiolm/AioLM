import type { Dispatch, SetStateAction } from "react";
import * as api from "../../shared/api/index";
import type { Locale } from "../../shared/i18n/i18nCatalog";
import { canBuildPrBackend, formatRuntimeVersion } from "../../shared/runtime/runtimeUtils";
import { translate } from "../../shared/i18n/i18nUnified";
import { finishTask, getTaskSnapshot, registerTask, type TaskState } from "../../shared/state/taskRegistry";
import { backendDisplayName, type BackendRow } from "./runtimesHelpers";
import { notifyRuntimeInventoryChanged } from '../../shared/runtime/runtimeInventoryEvents';
import { formatRuntimeError } from "../../shared/runtime/runtimeErrorText";
import { isIpcErrorKind } from "../../shared/api/ipcError";

const RUNTIME_TASK_ID = "runtime-operation";

type RuntimeTaskOwner = { id: string; cancel: () => Promise<void> };

function beginRuntimeTask(
  label: string,
  phase: string,
  installs = false,
  runtimeRef?: { backend: string; build: string },
): RuntimeTaskOwner | null {
  if (getTaskSnapshot().some(task => task.id === RUNTIME_TASK_ID && (task.state === 'running' || task.state === 'cancelling'))) return null;
  // Each acquisition has its own cancel token: a late response cannot finish
  // a newer operation registered under the same shared task ID.
  const cancel = () => api.rtCancel();
  const id = registerTask({
    id: RUNTIME_TASK_ID,
    kind: "runtime",
    downloadKind: installs ? "runtime" : undefined,
    label,
    phase,
    interruptible: true,
    // An install that stops mid-transfer keeps its bytes (the backend's
    // pending entry survives cancel), so the download center names this
    // control Pause and offers Resume from the paused section, like a model.
    pausable: installs,
    ...(runtimeRef ? { runtimeRef } : {}),
    cancel,
    notifyOnComplete: installs ? "download" : undefined,
  });
  return { id, cancel };
}

function finishRuntimeTask(owner: RuntimeTaskOwner, state: Exclude<TaskState, 'running' | 'cancelling'>, detail?: string): void {
  if (getTaskSnapshot().find(task => task.id === owner.id)?.cancel === owner.cancel) finishTask(owner.id, state, detail);
}

interface CommonDeps {
  locale: Locale;
  flashT: (message: string) => void;
  setFailure: (message: string | null) => void;
  serverRunning: boolean;
}

/** Downloads and installs the latest resolved build for one backend. */
export async function runInstall(
  backend: string,
  rows: BackendRow[],
  setRows: Dispatch<SetStateAction<BackendRow[]>>,
  refresh: () => Promise<void>,
  prBusy: boolean,
  bundleBusy: boolean,
  deps: CommonDeps,
): Promise<void> {
  if (prBusy || bundleBusy || rows.some(row => row.busy)) return;
  const row = rows.find((item) => item.backend === backend);
  const info = row?.latest;
  if (!info) {
    deps.flashT(translate(deps.locale, "ui.noLatestResolved"));
    return;
  }
  if (deps.serverRunning) {
    deps.flashT(translate(deps.locale, "ui.stopBeforeRuntime"));
    return;
  }
  const backendLabel = backendDisplayName(deps.locale, backend);
  const buildLabel = formatRuntimeVersion(info.build);
  const taskLabel = buildLabel ? `llama.cpp · ${backendLabel} · ${buildLabel}` : `llama.cpp · ${backendLabel}`;
  const owner = beginRuntimeTask(taskLabel, "preparing", true, { backend, build: info.build });
  if (!owner) { deps.flashT(translate(deps.locale, "ui.runtimeOperationInProgress")); return; }
  deps.setFailure(null);
  setRows((previous) => previous.map((item) => item.backend === backend ? { ...item, busy: true } : item));
  try {
    const installed = await api.rtInstall(backend, info.build);
    notifyRuntimeInventoryChanged();
    deps.flashT(translate(deps.locale, "ui.installedOk", { backend: backendLabel, build: formatRuntimeVersion(info.build, installed?.version) }));
    await refresh();
    finishRuntimeTask(owner, "completed");
  } catch (error) {
    const message = formatRuntimeError(deps.locale, error);
    const cancelled = isIpcErrorKind(error, "cancelled");
    if (cancelled) deps.flashT(translate(deps.locale, "ui.installCancelled"));
    else deps.setFailure(`${translate(deps.locale, "ui.installFailed")}: ${message}`);
    finishRuntimeTask(owner, cancelled ? "cancelled" : "failed", message);
  } finally {
    setRows((previous) => previous.map((item) => item.backend === backend ? { ...item, busy: false, progress: null } : item));
  }
}

/** Makes an already-installed build active. */
/** Exports one installed build as a portable archive. */
export async function runExportRuntime(
  backend: string,
  build: string,
  runtimeBusy: boolean,
  setBundleBusy: (value: boolean) => void,
  setBundleProgress: (value: api.DownloadProgress | null) => void,
  deps: CommonDeps,
  version?: api.RuntimeVersion,
): Promise<void> {
  if (runtimeBusy) return;
  if (deps.serverRunning) {
    deps.flashT(translate(deps.locale, "ui.stopBeforeRuntime"));
    return;
  }
  const owner = beginRuntimeTask(translate(deps.locale, "ui.exportRuntime"), translate(deps.locale, "ui.runtimeBundleWorking"));
  if (!owner) { deps.flashT(translate(deps.locale, "ui.runtimeOperationInProgress")); return; }
  deps.setFailure(null);
  setBundleBusy(true);
  setBundleProgress(null);
  try {
    const info = await api.rtExport(backend, build);
    deps.flashT(translate(deps.locale, "ui.runtimeBundleExported", {
      backend: backendDisplayName(deps.locale, info.backend),
      build: formatRuntimeVersion(info.build, version),
      path: info.path,
      sha: info.archive_sha256,
    }));
    finishRuntimeTask(owner, "completed");
  } catch (error) {
    const message = formatRuntimeError(deps.locale, error);
    const cancelled = isIpcErrorKind(error, "cancelled");
    if (cancelled) {
      deps.flashT(translate(deps.locale, "ui.runtimeBundleCancelled"));
    } else {
      deps.setFailure(translate(deps.locale, "ui.runtimeBundleExportFailed") + ": " + message);
    }
    finishRuntimeTask(owner, cancelled ? "cancelled" : "failed", message);
  } finally {
    setBundleBusy(false);
    setBundleProgress(null);
  }
}

/** Imports a portable runtime archive picked by the user. */
export async function runImportRuntime(
  runtimeBusy: boolean,
  setBundleBusy: (value: boolean) => void,
  setBundleProgress: (value: api.DownloadProgress | null) => void,
  refresh: (force?: boolean) => Promise<void>,
  deps: CommonDeps,
): Promise<void> {
  if (runtimeBusy) return;
  if (deps.serverRunning) {
    deps.flashT(translate(deps.locale, "ui.stopBeforeRuntime"));
    return;
  }
  const owner = beginRuntimeTask(translate(deps.locale, "ui.importRuntimeBundle"), translate(deps.locale, "ui.runtimeBundleWorking"));
  if (!owner) { deps.flashT(translate(deps.locale, "ui.runtimeOperationInProgress")); return; }
  deps.setFailure(null);
  setBundleBusy(true);
  setBundleProgress(null);
  try {
    const installed = await api.rtImport();
    notifyRuntimeInventoryChanged();
    deps.flashT(translate(deps.locale, "ui.runtimeBundleImported", { backend: backendDisplayName(deps.locale, installed.backend), build: formatRuntimeVersion(installed.build, installed.version) }));
    await refresh(true);
    finishRuntimeTask(owner, "completed");
  } catch (error) {
    const message = formatRuntimeError(deps.locale, error);
    const cancelled = isIpcErrorKind(error, "cancelled");
    if (cancelled) {
      deps.flashT(translate(deps.locale, "ui.runtimeBundleCancelled"));
    } else {
      deps.setFailure(translate(deps.locale, "ui.runtimeBundleImportFailed") + ": " + message);
    }
    finishRuntimeTask(owner, cancelled ? "cancelled" : "failed", message);
  } finally {
    setBundleBusy(false);
    setBundleProgress(null);
  }
}

/**
 * Step one of two. Resolve the PR and show who wrote it, where it lives and
 * which commit it points at. Nothing is downloaded or compiled until the
 * user has seen this and agreed to it.
 */
export async function runReviewPullRequest(
  prSource: string,
  prBackend: string,
  rows: BackendRow[],
  prBusy: boolean,
  bundleBusy: boolean,
  prReviewBusy: boolean,
  setPrReviewBusy: (value: boolean) => void,
  setPrPreview: (value: { backend: string; source: string; preview: api.PullRequestPreview } | null) => void,
  deps: CommonDeps,
): Promise<void> {
  const source = prSource.trim();
  const backend = prBackend;
  if (!source) {
    deps.flashT(translate(deps.locale, "ui.enterPrSource"));
    return;
  }
  // The backend refuses these before it downloads anything; say so without
  // a round trip, and keep it on screen instead of flashing it away.
  if (!canBuildPrBackend(backend)) {
    deps.setFailure(translate(deps.locale, "ui.prBackendBlocked", { backend: backendDisplayName(deps.locale, backend) }));
    return;
  }
  if (deps.serverRunning) {
    deps.flashT(translate(deps.locale, "ui.stopBeforeRuntime"));
    return;
  }
  if (prBusy || bundleBusy || prReviewBusy || rows.some((row) => row.busy)) return;
  deps.setFailure(null);
  setPrReviewBusy(true);
  try {
    setPrPreview({ backend, source, preview: await api.rtPrPreview(backend, source) });
  } catch (error) {
    deps.setFailure(`${translate(deps.locale, "ui.prPreviewFailed")}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    setPrReviewBusy(false);
  }
}

export interface PrInstallState {
  pending: { backend: string; source: string; preview: api.PullRequestPreview };
  prBusy: boolean;
  bundleBusy: boolean;
  rows: BackendRow[];
  setPrPreview: (value: null) => void;
  setPrBusy: (value: boolean) => void;
  setActivePrBackend: (value: string | null) => void;
  setCancelBusy: (value: boolean) => void;
  setPrSource: (value: string) => void;
  setRows: Dispatch<SetStateAction<BackendRow[]>>;
  refresh: () => Promise<void>;
}

/**
 * Step two. The confirmed head commit goes back to the backend, which
 * re-resolves the PR and refuses to build anything else — so a branch that
 * is force-pushed between the dialog and this call is caught, not built.
 */
export async function runInstallPullRequest(state: PrInstallState, deps: CommonDeps): Promise<void> {
  if (state.prBusy || state.bundleBusy || state.rows.some((row) => row.busy)) return;
  // Pin the backend for the whole run: the busy flag has to be cleared on
  // the row it was set on, whatever the picker says by the time we finish.
  const { backend, source, preview } = state.pending;
  const backendLabel = backendDisplayName(deps.locale, backend);
  if (!canBuildPrBackend(backend)) {
    state.setPrPreview(null);
    deps.setFailure(translate(deps.locale, "ui.prBackendBlocked", { backend: backendLabel }));
    return;
  }
  if (deps.serverRunning) {
    state.setPrPreview(null);
    deps.flashT(translate(deps.locale, "ui.stopBeforeRuntime"));
    return;
  }
  const prNumber = preview.pull_request ?? source.replace(/^#/, "");
  const prLabel = translate(deps.locale, "ui.runtimePrBuild", { pr: prNumber });
  const owner = beginRuntimeTask(`llama.cpp · ${prLabel} · ${backendLabel}`, "resolving", true, { backend, build: `pr${prNumber}` });
  if (!owner) {
    state.setPrPreview(null);
    deps.flashT(translate(deps.locale, "ui.runtimeOperationInProgress"));
    return;
  }
  state.setPrPreview(null);
  deps.setFailure(null);
  state.setPrBusy(true);
  state.setActivePrBackend(backend);
  state.setRows((previous) => previous.map((item) => item.backend === backend ? { ...item, busy: true, progress: null } : item));
  try {
    const installed = await api.rtInstallPr(backend, source, preview.commit);
    notifyRuntimeInventoryChanged();
    // A PR keeps one directory, so a rebuild swaps the bytes behind a row
    // whose name did not change. Say which commit went away.
    const replaced = installed.replaced;
    deps.flashT(replaced
      ? translate(deps.locale, "ui.installedPrReplacedOk", { backend: backendLabel, pr: installed.source?.pull_request ?? source, previous: replaced.previous_commit.slice(0, 7) })
      : translate(deps.locale, "ui.installedPrOk", { backend: backendLabel, pr: installed.source?.pull_request ?? source }));
    state.setPrSource("");
    await state.refresh();
    finishRuntimeTask(owner, "completed");
  } catch (error) {
    const message = formatRuntimeError(deps.locale, error);
    const cancelled = isIpcErrorKind(error, "cancelled");
    if (cancelled) deps.flashT(translate(deps.locale, "ui.installCancelled"));
    else deps.setFailure(`${translate(deps.locale, "ui.installFailed")}: ${message}`);
    finishRuntimeTask(owner, cancelled ? "cancelled" : "failed", message);
  } finally {
    state.setPrBusy(false);
    state.setActivePrBackend(null);
    state.setCancelBusy(false);
    state.setRows((previous) => previous.map((item) => item.backend === backend ? { ...item, busy: false, progress: null } : item));
  }
}
