import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "@/shared/api/index";
import type { AppStore } from "@/shared/state/store";
import { defaultPrBackendForDevice, formatRuntimeVersion } from "@/shared/runtime/runtimeUtils";
import { publishInstalledRuntimes } from "@/shared/runtime/installedRuntimes";
import { notifyRuntimeInventoryChanged } from "@/shared/runtime/runtimeInventoryEvents";
import { useI18n } from "@/shared/i18n/i18n";
import { formatRuntimeError } from "@/shared/runtime/runtimeErrorText";
import { isServerBusy } from "@/shared/runtime/serverLifecycle";
import { useSessionPolling } from "@/shared/hooks/useSessionPolling";
import { useFlashMessage } from "@/shared/hooks/useFlashMessage";
import { isDownloadCenterTask, useTasks } from "@/shared/state/taskRegistry";
import { subscribeRuntimeProgress } from "@/shared/state/runtimeProgressTask";
import { BACKENDS, backendDisplayName, initialRows, mergeBackendRows, readLatestCache, readShowAll, writeLatestCache, writeShowAll, type BackendRow } from "../lib/runtimesHelpers";
import { runExportRuntime, runImportRuntime, runInstall, runInstallPullRequest, runReviewPullRequest } from "../lib/runtimesActions";

/** Owns all Runtimes panel state: backend catalog rows, device detection, the
 * two-step pull-request build flow, portable bundle import/export, and the native install-progress subscription.
 *
 * The panel manages installed builds and never reads the execution configuration,
 * which belongs to the profile a model is launched with. */
export function useRuntimesController(store: AppStore, active: boolean, native = true) {
  const { locale, t } = useI18n();
  const [rows, setRows] = useState<BackendRow[]>(initialRows);
  const [flash, flashT] = useFlashMessage();
  // Failures stay on screen until dismissed; a 4s flash is not long enough to
  // read a preflight diagnostic, let alone act on it.
  const [failure, setFailure] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [prBackend, setPrBackend] = useState(() => defaultPrBackendForDevice(null));
  const [prSource, setPrSource] = useState("");
  const [prBusy, setPrBusy] = useState(false);
  const [bundleBusy, setBundleBusy] = useState(false);
  const [bundleProgress, setBundleProgress] = useState<api.DownloadProgress | null>(null);
  const [activePrBackend, setActivePrBackend] = useState<string | null>(null);
  const [prReviewBusy, setPrReviewBusy] = useState(false);
  // The resolved pull request awaiting confirmation. Holding the backend and
  // the raw source alongside it keeps the build bound to what was reviewed.
  const [prPreview, setPrPreview] = useState<{ backend: string; source: string; preview: api.PullRequestPreview } | null>(null);
  const [pendingUninstall, setPendingUninstall] = useState<{ backend: string; build: string } | null>(null);
  const [uninstallBusy, setUninstallBusy] = useState(false);
  // A cancel is a one-shot request to the backend; a second click while the
  // first is in flight would only produce a duplicate failure banner.
  const [cancelBusy, setCancelBusy] = useState(false);
  const [device, setDevice] = useState<api.DeviceReport | null>(null);
  const [showAll, setShowAll] = useState(readShowAll);
  const refreshGeneration = useRef(0);
  const prBackendTouched = useRef(false);
  // Sessions, default included, report the runtime they run or will run from
  // while running, starting and stopping. A model holds back only the runtime
  // it uses; models elsewhere never lock installs, transfers or registration.
  const [liveSessions, setLiveSessions] = useState<api.SessionSummary[]>([]);
  useSessionPolling({ active, onData: sessions => setLiveSessions(sessions.filter(session => isServerBusy(session.state))) });
  const usesRuntime = (match: (session: api.SessionSummary) => boolean) => liveSessions.some(session => match(session)
    // A load that names no runtime yet may still resolve to any of them.
    || (session.state === "starting" && !session.runtime && !session.provider_runtime));
  /** Why a model keeps this llama.cpp build from being installed over or removed now, if one does. */
  const modelHold = (backend: string, build: string): string | null =>
    usesRuntime(session => !!session.runtime && sameRuntimeBuild(session.runtime, backend, build)) ? t("ui.runtimeInUse") : null;
  // A bundle names its build only inside the archive, so importing one waits
  // for every model that runs from a llama.cpp build.
  const importHold = usesRuntime(session => !!session.runtime) ? t("ui.runtimeBundleImportInUse") : null;
  const providerRuntimeInUse = (provider: string, runtimeId: string) =>
    usesRuntime(session => session.provider_runtime?.provider === provider && session.provider_runtime.runtime_id === runtimeId);
  const tasks = useTasks();
  const ownedRuntimeBusy = bundleBusy || prBusy || rows.some((row) => row.busy);
  const runtimeBusy = ownedRuntimeBusy
    || tasks.some(task => task.id === 'runtime-operation' && (task.state === 'running' || task.state === 'cancelling'));
  // A download install leaves every other runtime removable; the backend
  // refuses only the build it writes. Anything else keeps all of them.
  const downloadingRuntime = bundleBusy || prBusy ? undefined : tasks.find(
    (task) =>
      task.id === "runtime-operation"
      && task.downloadKind === "runtime"
      && (task.state === "running" || task.state === "cancelling"),
  )?.runtimeRef;
  const exclusiveRuntimeBusy = runtimeBusy && !downloadingRuntime;
  const removalBlocked = (backend: string, build: string) => exclusiveRuntimeBusy
    || (!!downloadingRuntime && sameRuntimeBuild(downloadingRuntime, backend, build));
  const hasFailedRuntimeDownload = tasks.some(
    (task) =>
      task.id === "runtime-operation"
      && isDownloadCenterTask(task)
      && (task.state === "failed" || task.state === "crashed"),
  );
  const activeDownloadSpeedBps = tasks.find(
    (task) =>
      task.id === "runtime-operation"
      && isDownloadCenterTask(task)
      && (task.state === "running" || task.state === "cancelling"),
  )?.speedBps;

  const fail = (label: string, error: unknown) => {
    setFailure(`${label}: ${error instanceof Error ? error.message : String(error)}`);
  };

  const refresh = useCallback(async (force = false) => {
    const generation = ++refreshGeneration.current;
    setLoadError(null);
    try {
      const installed = await api.rtList();
      if (generation !== refreshGeneration.current) return;
      publishInstalledRuntimes(installed);
      const updateRows = (
        latestFor: (backend: string) => api.LatestInfo | null,
        latestErrorFor: (backend: string) => string | null,
      ) => setRows((previous) => {
        // The published list is shared and mutable; observe it when React
        // applies the row update, not before the latest probes await.
        const installedByBackend = new Map<string, api.InstalledRuntime[]>();
        for (const item of installed) {
          const backendItems = installedByBackend.get(item.backend);
          if (backendItems) backendItems.push(item);
          else installedByBackend.set(item.backend, [item]);
        }
        return mergeBackendRows(previous, installed).map((row) => ({
          ...row,
          installed: installedByBackend.get(row.backend) ?? [],
          latest: latestFor(row.backend),
          latestErr: latestErrorFor(row.backend),
          latestLoaded: true,
        }));
      });
      const cached = force ? null : readLatestCache();
      if (cached) {
        updateRows(
          backend => cached.infos[backend] ?? null,
          backend => cached.infos[backend] ? null : cached.errors?.[backend] ?? null,
        );
        return;
      }
      const probes = await Promise.all(BACKENDS.map(async (backend) => {
        try {
          return { backend: backend.id, info: await api.rtLatest(backend.id, force), error: null as string | null };
        } catch (error) {
          return { backend: backend.id, info: null, error: error instanceof Error ? error.message : String(error) };
        }
      }));
      if (generation !== refreshGeneration.current) return;
      const infos: Record<string, api.LatestInfo> = {};
      const errors: Record<string, string> = {};
      const latestErrors = new Map<string, string | null>();
      for (const probeResult of probes) {
        if (!latestErrors.has(probeResult.backend)) latestErrors.set(probeResult.backend, probeResult.error);
        if (probeResult.info) infos[probeResult.backend] = probeResult.info;
        else if (probeResult.error) errors[probeResult.backend] = probeResult.error;
      }
      if (Object.keys(infos).length > 0 || Object.keys(errors).length > 0) writeLatestCache(infos, errors);
      updateRows(
        backend => infos[backend] ?? null,
        backend => latestErrors.get(backend) ?? null,
      );
    } catch (error) {
      if (generation !== refreshGeneration.current) return;
      const message = error instanceof Error ? error.message : String(error);
      setLoadError(message);
      setRows((previous) => previous.map((row) => ({ ...row, latestErr: row.latestErr ?? message, latestLoaded: true })));
    }
  }, []);

  useEffect(() => {
    // Cheap (a few registry reads) and re-read on every visit so swapping a GPU
    // or driver is reflected without restarting the app.
    if (active) {
      void api.deviceProfile().then((report) => {
        setDevice(report);
        if (!prBackendTouched.current) setPrBackend(defaultPrBackendForDevice(report));
      }).catch(() => setDevice(null));
      if (native) void refresh();
    }
  }, [active, native, refresh]);

  // Subscribe through the shared runtime-progress hub so mounting Runtimes
  // alongside AppShell or resumeRuntimeDownload reuses one native listener.
  useEffect(() => {
    return subscribeRuntimeProgress((progress) => {
      if (progress.backend === "import" || progress.backend === "export") {
        setBundleProgress((previous) =>
          previous &&
          previous.backend === progress.backend &&
          previous.build === progress.build &&
          previous.phase === progress.phase &&
          previous.received === progress.received &&
          previous.total === progress.total
            ? previous
            : progress,
        );
      } else {
        setRows((previous) => {
          const index = previous.findIndex((row) => row.backend === progress.backend);
          if (index < 0) return previous;
          const current = previous[index]!.progress;
          if (
            current &&
            current.backend === progress.backend &&
            current.build === progress.build &&
            current.phase === progress.phase &&
            current.received === progress.received &&
            current.total === progress.total
          ) {
            return previous;
          }
          return previous.map((row, rowIndex) => (rowIndex === index ? { ...row, progress } : row));
        });
      }
    });
  }, []);

  const cancelInstall = async () => {
    if (cancelBusy) return;
    setCancelBusy(true);
    try {
      await api.rtCancel();
    } catch (error) {
      fail(t("ui.cancelFailed"), error);
    } finally {
      setCancelBusy(false);
    }
  };

  const commonDeps = { locale, flashT, setFailure, modelHold };
  const installedVersion = (backend: string, build: string) =>
    rows.find((row) => row.backend === backend)?.installed.find((item) => item.build === build)?.version;
  const exportRuntime = (backend: string, build: string) => runExportRuntime(backend, build, runtimeBusy, setBundleBusy, setBundleProgress, commonDeps, installedVersion(backend, build));
  const importRuntime = () => runImportRuntime(runtimeBusy, importHold, setBundleBusy, setBundleProgress, refresh, commonDeps);
  const install = (backend: string) => runInstall(backend, rows, setRows, refresh, prBusy, bundleBusy, commonDeps);
  const reviewPullRequest = () => runReviewPullRequest(prSource, prBackend, rows, prBusy, bundleBusy, prReviewBusy, setPrReviewBusy, setPrPreview, commonDeps);

  const installPullRequest = () => {
    if (!prPreview) return Promise.resolve();
    return runInstallPullRequest({
      pending: prPreview,
      prBusy,
      bundleBusy,
      rows,
      setPrPreview,
      setPrBusy,
      setActivePrBackend,
      setCancelBusy,
      setPrSource,
      setRows,
      refresh,
    }, commonDeps);
  };

  const performUninstall = async (backend: string, build: string) => {
    if (uninstallBusy || removalBlocked(backend, build)) return;
    const hold = modelHold(backend, build);
    if (hold) {
      setPendingUninstall(null);
      flashT(hold);
      return;
    }
    setFailure(null);
    setUninstallBusy(true);
    try {
      await api.rtUninstall(backend, build);
      notifyRuntimeInventoryChanged();
      flashT(t("ui.uninstalledOk", { backend: backendDisplayName(locale, backend), build: formatRuntimeVersion(build, installedVersion(backend, build)) }));
      // Removing a build clears it from every profile that named it, so the
      // panel reloads the configuration rather than keeping a selection that
      // no longer exists on disk.
      await Promise.all([refresh(), store.loadConfig()]);
    } catch (error) {
      setFailure(`${t("ui.uninstallFailed")}: ${formatRuntimeError(locale, error)}`);
    } finally {
      setUninstallBusy(false);
      setPendingUninstall(null);
    }
  };

  const uninstall = async (backend: string, build: string) => {
    if (removalBlocked(backend, build)) return;
    const hold = modelHold(backend, build);
    if (hold) {
      flashT(hold);
      return;
    }
    setPendingUninstall({ backend, build });
  };

  const confirmUninstall = async () => {
    if (!pendingUninstall) return;
    await performUninstall(pendingUninstall.backend, pendingUninstall.build);
  };

  const toggleShowAll = () => {
    const next = !showAll;
    setShowAll(next);
    writeShowAll(next);
  };

  return {
    locale, rows, flash, flashT, failure, setFailure, loadError,
    prBackend, setPrBackend, prBackendTouched,
    prSource, setPrSource, prBusy, bundleBusy, bundleProgress, activePrBackend, prReviewBusy,
    prPreview, setPrPreview, pendingUninstall, setPendingUninstall, uninstallBusy, cancelBusy,
    device, showAll, toggleShowAll, modelHold, importHold, providerRuntimeInUse, runtimeBusy, ownedRuntimeBusy, exclusiveRuntimeBusy, removalBlocked,
    hasFailedRuntimeDownload, activeDownloadSpeedBps,
    refresh,
    cancelInstall, exportRuntime, importRuntime, install,
    reviewPullRequest, installPullRequest, uninstall, confirmUninstall,
  };
}

/** Builds live in directories, so names differing only in case are one build. */
function sameRuntimeBuild(ref: { backend: string; build: string }, backend: string, build: string): boolean {
  return ref.backend.toLowerCase() === backend.toLowerCase() && ref.build.toLowerCase() === build.toLowerCase();
}
