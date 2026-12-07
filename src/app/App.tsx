import { useModelName } from '../shared/ui/ModelName';
import { lazy, startTransition, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { applyTheme, persistThemeMode, subscribeToSystemTheme } from "../shared/config/theme";
import "../styles/app.css";


import * as api from "../shared/api/index";
import { errorMessage } from "../shared/api/errors";
import { modelStatusKey, verificationOverrideKey } from "../shared/lib/serverLifecycle";
import { useAppStore } from "../shared/state/store";
import EmptyState from "../shared/ui/EmptyState";
import FeedbackBanner from "../shared/ui/FeedbackBanner";
import ConfirmDialog from "../shared/ui/ConfirmDialog";
import type { AppCommandPaletteOptions } from "./AppCommandPalette";
import { commandPaletteCopy } from "../shared/i18n/commandPaletteCopy";
import TaskStrip from "../shared/ui/TaskStrip";
import { TaskCancellationProvider } from "../shared/ui/TaskCancellation";
import { getTaskSnapshot, type AppTask } from "../shared/state/taskRegistry";
import { useModelDownloadTask } from "../shared/state/modelDownloadTask";
import { useRuntimeProgressTask } from "../shared/state/runtimeProgressTask";
import { PanelBoundary } from "../shared/ui/ErrorBoundary";
import { navigationGroups, navigationText, type ViewId } from "./navigation";
import AppHeader from "./AppHeader";
import AppSidebar from "./AppSidebar";
import { headerTrayState, isErrorSessionState, isLiveSessionState, sessionStopBlocked, useHeaderSessions, type HeaderSession } from "./useHeaderSessions";
import { formatHeaderSessionText, headerSessionsCopy } from "../shared/i18n/headerSessionsCopy";
import { sessionDefinitionFromStatus } from "../shared/runtime/sessionUtils";
import InitialSurface, { SurfaceLoading } from "../shared/ui/InitialSurface";
import type { SetupChoices } from "../features/onboarding/Onboarding";
import type { SettingsNavigationRequest } from "../features/settings/Settings";
import PanelFeedback, { ActivePanelContext, PanelFeedbackProvider, PanelFeedbackOutlet } from "../shared/ui/PanelFeedback";

import { detectLocale, useI18n } from "../shared/i18n/i18n";
import { providerDisplayName, providerOf } from '../shared/api/providers';
import { loadPreferences, resetPreferences, savePreferences, type AppPreferences } from "../shared/config/preferences";
import { applyTypography } from "../shared/config/typography";
import { normalizeDisplayText } from "../shared/lib/displayPaths";
import { DraftGuardProvider } from '../shared/state/draftGuard';
import { previewExecution } from '../shared/state/modelExecutionState';
import { useExecutionStore } from '../features/models/useExecutionStore';
import { usePendingDeletionCleanup } from '../features/models/usePendingDeletionCleanup';
import { executionText } from '../shared/i18n/executionI18n';
import type { ExecutionSection } from '../features/models/ModelWorkspace';
import { ModelSettingsProvider, useModelSettings, MANAGE_MODEL_RUNTIMES } from '../features/model-settings/ModelSettingsProvider';
import { modelChoiceRequest } from '../shared/state/modelSettingsContext';
import AppUpdateNotice from '../features/updates/AppUpdateNotice';
import RuntimeFailureDetails from '../shared/ui/RuntimeFailureDetails';

const DashboardPanel = lazy(() => import("../features/dashboard/Dashboard"));
const LogsPanel = lazy(() => import("../features/runtime-logs/LogsPanel"));
const ChatPanel = lazy(() => import("../features/chat/Chat"));
const DiscoverPanel = lazy(() => import("../features/discover/Discover"));
const DeveloperPanel = lazy(() => import("../features/developer/Developer"));
const McpPanel = lazy(() => import("../features/mcp/Mcp"));
const ModelWorkspace = lazy(() => import("../features/models/ModelWorkspace"));

const BenchPanel = lazy(() => import("../features/bench/Bench"));
const RuntimesPanel = lazy(() => import("../features/runtimes/Runtimes"));
const ProjectsPanel = lazy(() => import("../features/projects/Projects"));
const SettingsPanel = lazy(() => import("../features/settings/Settings"));
// The palette, its search index and data readers load on first open.
const AppCommandPalette = lazy(() => import("./AppCommandPalette"));
const navigationEntries = navigationGroups.flatMap(group => group.items);

function PanelLoading({ title }: { title: string }) {
  const { t } = useI18n();
  return <div className="surface-loading panel-loading" role="status" aria-label={t("extra.loading")}><h1 className="sr-only">{title}</h1><span className="panel-spinner" aria-hidden="true" /></div>;
}

function LazyPanel({ children, title }: { children: React.ReactNode; title: string }) {
  return <Suspense fallback={<PanelLoading title={title} />}><InitialSurface>{children}</InitialSurface></Suspense>;
}

/** A task blocks a tab change only while it is active and registered as
 * unable to survive navigation (`interruptible: false`); see taskRegistry.ts. */
export function findTaskBlockingTabLeave(tasks: AppTask[]): AppTask | undefined {
  return tasks.find((task) => (task.state === "running" || task.state === "cancelling") && !task.interruptible);
}

export default function App() {
  return <DraftGuardProvider><AppContent /></DraftGuardProvider>;
}

function AppContent() {
  const [preferences, setPreferences] = useState<AppPreferences>(() => loadPreferences());
  const baseStore = useAppStore({ autoStart: preferences.server.autoStart });
  const { t } = useI18n();
  if (baseStore.bootState === 'loading') return <SurfaceLoading />;
  if (baseStore.bootState === 'error') return <div className="app-runtime-empty"><EmptyState headingLevel={1} title={t('error.attention')} description={baseStore.bootError ?? t('error.wrong')} action={{ label: t('common.retry'), onClick: () => { void baseStore.loadConfig().catch(() => undefined); } }} /></div>;
  return <InitializedApp preferences={preferences} setPreferences={setPreferences} baseStore={baseStore} />;
}

type InitializedAppProps = { preferences: AppPreferences; setPreferences: React.Dispatch<React.SetStateAction<AppPreferences>>; baseStore: ReturnType<typeof useAppStore> };

function InitializedApp({ preferences, setPreferences, baseStore }: InitializedAppProps) {
  // The config queue publishes optimistic values. Only a successful native save
  // may open the workspace; a pending save must keep this wizard mounted.
  const [needsSetup, setNeedsSetup] = useState(() => baseStore.cfg?.onboarding_completed === false);
  const [preferencesReady, setPreferencesReady] = useState(needsSetup);
  const [setupModule, setSetupModule] = useState<typeof import("../features/onboarding/Onboarding") | null>(null);
  const [setupError, setSetupError] = useState<Error | null>(null);
  const { setLocale, t } = useI18n();
  useEffect(() => {
    if (!needsSetup) return;
    let current = true;
    void import("../features/onboarding/Onboarding").then(
      module => { if (current) setSetupModule(module); },
      cause => { if (current) setSetupError(cause instanceof Error ? cause : new Error(String(cause))); },
    );
    return () => { current = false; };
  }, [needsSetup]);
  useEffect(() => {
    if (preferencesReady) return;
    // Earlier releases followed the OS until a language was explicitly saved.
    // Preserve that choice for returning users, after native config distinguishes
    // them from a fresh installation whose first screen must stay in English.
    const restored = loadPreferences(detectLocale());
    savePreferences(restored);
    setPreferences(restored);
    setLocale(restored.locale);
    setPreferencesReady(true);
  }, [preferencesReady, setPreferences, setLocale]);
  if (!preferencesReady) return <SurfaceLoading />;
  if (needsSetup && baseStore.cfg) {
    if (setupError) {
      // No wizard edits exist yet. A user-requested reload creates a fresh
      // document module map instead of relying on a cached failed import.
      return <div className="app-runtime-empty" role="alert"><EmptyState headingLevel={1} title={t('error.attention')} description={normalizeDisplayText(setupError.message)} action={{ label: t('common.retry'), onClick: () => window.location.reload() }} /></div>;
    }
    if (!setupModule) return <SurfaceLoading />;
    const Onboarding = setupModule.default;
    const completeSetup = async (choices: SetupChoices) => {
      const next = { ...preferences, locale: choices.locale, theme: choices.theme };
      savePreferences(next, { required: true });
      persistThemeMode(next.theme);
      setPreferences(next);
      await baseStore.updateConfig({ models_dir: choices.modelsDir, onboarding_completed: true });
      setNeedsSetup(false);
    };
    return <Onboarding preferences={preferences} modelsDir={baseStore.cfg.models_dir} onComplete={completeSetup} />;
  }
  return <ReadyApp preferences={preferences} setPreferences={setPreferences} baseStore={baseStore} />;
}

function ReadyApp({ preferences, setPreferences, baseStore }: InitializedAppProps) {
  const { store, selectModel } = useExecutionStore(baseStore);
  return <TaskCancellationProvider><ModelSettingsProvider store={store}><AppShell preferences={preferences} setPreferences={setPreferences} store={store} selectModel={selectModel} /></ModelSettingsProvider></TaskCancellationProvider>;
}

function AppShell({ preferences, setPreferences, store, selectModel }: { preferences: AppPreferences; setPreferences: React.Dispatch<React.SetStateAction<AppPreferences>>; store: ReturnType<typeof useAppStore>; selectModel: (path: string) => Promise<void> }) {
  const modelSettings = useModelSettings()!;
  const { t, locale, setLocale } = useI18n();
  const executionCopy = executionText[locale];
  const [executionSection, setExecutionSection] = useState<{ id: ExecutionSection; revision: number }>({ id: 'setup', revision: 0 });
  const [view, setView] = useState<ViewId>("dashboard");
  const [runtimeEngineRequest, setRuntimeEngineRequest] = useState<{ provider?: api.ProviderId; revision: number }>();
  const [chatThreadRequest, setChatThreadRequest] = useState<{ id: string; revision: number } | null>(null);
  const [projectRequest, setProjectRequest] = useState<{ id: string; revision: number } | null>(null);
  const [mcpServerRequest, setMcpServerRequest] = useState<{ id: string; revision: number } | null>(null);
  const [settingsNavigationRequest, setSettingsNavigationRequest] = useState<SettingsNavigationRequest | null>(null);
  const [visited, setVisited] = useState<Set<ViewId>>(() => new Set(["dashboard"]));
  const [menuOpen, setMenuOpen] = useState(false);
  // Desktop-only rail state (defaults collapsed and floats on hover/focus); mobile drawer always shows full labels.
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try { return window.localStorage.getItem("aiolm.sidebarCollapsed") !== "false"; } catch { return true; }
  });
  useEffect(() => {
    try { window.localStorage.setItem("aiolm.sidebarCollapsed", String(sidebarCollapsed)); } catch { /* ignore storage limits */ }
  }, [sidebarCollapsed]);
  const [settingsUpdateRequest, setSettingsUpdateRequest] = useState(0);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const paletteOpenRef = useRef(paletteOpen);
  paletteOpenRef.current = paletteOpen;
  const closePalette = useCallback(() => setPaletteOpen(false), []);
  // Stays mounted after the first open so closing restores focus like before.
  const [paletteLoaded, setPaletteLoaded] = useState(false);
  if (paletteOpen && !paletteLoaded) setPaletteLoaded(true);
  const [pendingNavigation, setPendingNavigation] = useState<{ next: ViewId; task: string; afterConfirm?: () => void } | null>(null);
  const confirmedRuntimeEvents = useRef(new WeakSet<Event>());
  const menuRef = useRef<HTMLDialogElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  // Held here, not in Discover, so a download keeps reporting after the user
  // navigates away from the page that started it.
  useModelDownloadTask();
  useRuntimeProgressTask();
  // A deletion the last run left with references to clean is finished here,
  // whichever page opens first.
  usePendingDeletionCleanup(store);
  const copy = navigationText[locale];
  useEffect(() => {
    const dialog = menuRef.current;
    if (menuOpen && dialog && !dialog.open) dialog.showModal();
    if (!menuOpen && dialog?.open) { dialog.close(); menuButton.current?.focus(); }
    if (!dialog) return;
    const dismissBackdrop = (event: MouseEvent) => { if (event.target === dialog) setMenuOpen(false); };
    dialog.addEventListener("click", dismissBackdrop);
    return () => dialog.removeEventListener("click", dismissBackdrop);
  }, [menuOpen]);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(min-width: 960px)");
    const close = () => { if (media.matches) setMenuOpen(false); };
    media.addEventListener?.("change", close);
    return () => media.removeEventListener?.("change", close);
  }, []);
  const serverBusy = store.busy || store.status.state === "starting" || store.status.state === "stopping";
  // A launch the correctness gate refused names an override key in its message,
  // and that message was the only place it existed: without somewhere to accept
  // it, being told "or start it anyway with key ..." led nowhere.
  const [overrideAccepted, setOverrideAccepted] = useState(false);
  const [overrideBusy, setOverrideBusy] = useState(false);
  const [overrideError, setOverrideError] = useState("");
  const [dismissedRuntimeError, setDismissedRuntimeError] = useState<string | null>(null);
  useEffect(() => { setDismissedRuntimeError(null); }, [store.status.error]);
  const serverState = store.status.state;
  const runtimeError = store.status.error === dismissedRuntimeError ? undefined : store.status.error;
  const errorText = store.bootError || store.actionError || store.statusPollError || runtimeError || overrideError;
  const hasError = Boolean(errorText);
  // A failed launch keeps its runtime log with the error it explains; boot and
  // status-read failures are not about the model process and carry no log.
  const failureLog = (serverState === "failed" || serverState === "crashed") && !store.bootError && !store.statusPollError && !overrideError ? store.status.log_tail : undefined;
  const dismissErrors = () => {
    setDismissedRuntimeError(store.status.error ?? null);
    setOverrideError("");
    store.clearErrors();
  };
  const overrideKey = verificationOverrideKey(errorText);
  const acceptOverride = () => {
    if (!overrideKey || overrideBusy) return;
    setOverrideBusy(true);
    setOverrideError("");
    void api.allowVerificationOverride(overrideKey)
      .then(() => { setOverrideAccepted(true); dismissErrors(); })
      .catch(cause => { setOverrideError(errorMessage(cause)); })
      .finally(() => { setOverrideBusy(false); });
  };

  useEffect(() => {
    applyTheme(preferences.theme);
    persistThemeMode(preferences.theme);
    document.documentElement.lang = locale;
    document.documentElement.dataset.density = preferences.appearance.density;
    document.documentElement.classList.toggle("app-reduce-motion", preferences.appearance.reduceMotion);
    if (preferences.theme !== "system") return undefined;
    return subscribeToSystemTheme(() => applyTheme("system"));
  }, [locale, preferences.theme, preferences.appearance.density, preferences.appearance.reduceMotion]);

  // Applied as root custom properties so open panels restyle in place; nothing
  // remounts, so chat drafts and scroll positions survive a font change.
  const { fontFamily, codeFontFamily } = preferences.appearance;
  const { lineSpacing } = preferences.chat;
  useEffect(() => {
    applyTypography(document.documentElement, { appearance: { fontFamily, codeFontFamily }, chat: { lineSpacing } });
  }, [fontFamily, codeFontFamily, lineSpacing]);

  useEffect(() => {
    if (preferences.locale !== locale) {
      setPreferences((current) => {
        const next = { ...current, locale };
        savePreferences(next);
        return next;
      });
    }
  }, [locale, preferences.locale, setPreferences]);

  const updatePreferences = (patch: Partial<AppPreferences>) => {
    setPreferences((current) => {
      const next = { ...current, ...patch };
      savePreferences(next);
      return next;
    });
    if (patch.locale) setLocale(patch.locale);
  };
  const resetAllPreferences = () => {
    const next = resetPreferences();
    setPreferences(next);
    setLocale(next.locale);
  };

  const navigate = (next: ViewId, afterConfirm?: () => void, confirmed = false): boolean => {
    if (next === 'tuning' || next === 'profiles' || next === 'lora') {
      modelSettings.open({ target: { kind: 'default' }, section: next }); setMenuOpen(false); return true;
    }
    const executionTarget = next === 'models' ? 'setup' : null;
    if (executionTarget) next = 'models';
    const blocking = findTaskBlockingTabLeave(getTaskSnapshot());
    if (!confirmed && blocking && next !== view) {
      setPendingNavigation({ next, task: blocking.label, afterConfirm });
      return false;
    }
    window.dispatchEvent(new Event("aiolm:navigate"));
    setMenuOpen(false);
    startTransition(() => {
      if (executionTarget) setExecutionSection(current => ({ id: executionTarget, revision: current.revision + 1 }));
      setVisited(current => current.has(next) ? current : new Set([...current, next]));
      setView(next);
    });
    return true;
  };
  const navigateRef = useRef(navigate); navigateRef.current = navigate;
  const viewRef = useRef(view); viewRef.current = view;
  useEffect(() => {
    const manage = (event: Event) => {
      if (!confirmedRuntimeEvents.current.has(event) && !navigateRef.current('runtimes', () => {
        const retry = new Event(MANAGE_MODEL_RUNTIMES, { cancelable: true });
        confirmedRuntimeEvents.current.add(retry);
        window.dispatchEvent(retry);
      })) { event.preventDefault(); return; }
      setRuntimeEngineRequest(previous => ({ revision: (previous?.revision ?? 0) + 1 }));
    };
    window.addEventListener(MANAGE_MODEL_RUNTIMES, manage);
    return () => window.removeEventListener(MANAGE_MODEL_RUNTIMES, manage);
  }, []);
  useEffect(() => {
    const onShortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      const key = event.key.toLowerCase();
      if (key === "k") {
        if (paletteOpenRef.current) {
          event.preventDefault();
          setPaletteOpen(false);
          return;
        }
        if (document.querySelector("dialog[open]")) return;
        event.preventDefault();
        setPaletteOpen(true);
        return;
      }
      if (document.querySelector("dialog[open]")) return;
      if (event.key === ",") {
        event.preventDefault();
        navigateRef.current("settings");
        return;
      }
      if (key === "b") {
        const target = event.target instanceof HTMLElement ? event.target : null;
        if (target && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
        event.preventDefault();
        setSidebarCollapsed((current) => !current);
        return;
      }
      if (key === "n" && viewRef.current === "chat") {
        event.preventDefault();
        window.dispatchEvent(new CustomEvent("aiolm:chat-new-thread"));
      }
    };
    window.addEventListener("keydown", onShortcut);
    return () => window.removeEventListener("keydown", onShortcut);
  }, []);
  // Choosing a model while the default slot is loaded starts a new session beside it.
  const openModels = () => {
    const cfg = store.getConfig();
    modelSettings.open(cfg ? modelChoiceRequest(cfg, store.status.state, undefined, 'model') : { target: { kind: 'default' }, section: 'model' });
  };
  const openTuning = () => { navigate("tuning"); };
  const openProfiles = () => { navigate("profiles"); };
  const openModelSettingsSection = (section: "runtime" | "tuning" | "sampling" | "reasoning" | "adapters" | "advanced" | "profiles") => {
    modelSettings.open({ target: { kind: "default" }, section });
    setMenuOpen(false);
  };
  const openSessionSettings = (sessionId: string) => {
    modelSettings.open({ target: { kind: "session", sessionId }, section: "model" });
    setMenuOpen(false);
  };
  const openSetting = (request: Omit<SettingsNavigationRequest, "revision">) => {
    const apply = () => setSettingsNavigationRequest((previous) => ({ ...request, revision: (previous?.revision ?? 0) + 1 }));
    if (navigate("settings", apply)) apply();
  };
  const openChatThread = (id: string) => {
    const apply = () => setChatThreadRequest((previous) => ({ id, revision: (previous?.revision ?? 0) + 1 }));
    if (navigate("chat", apply)) apply();
  };
  const openRuntimeEngine = (provider: api.ProviderId) => {
    const apply = () => setRuntimeEngineRequest((previous) => ({ provider, revision: (previous?.revision ?? 0) + 1 }));
    if (navigate("runtimes", apply)) apply();
  };
  const openInstalledModel = (path: string, projector: boolean) => {
    configureDownloadedModel({ path, projector });
  };
  const openProject = (id: string) => {
    const apply = () => setProjectRequest((previous) => ({ id, revision: (previous?.revision ?? 0) + 1 }));
    if (navigate("projects", apply)) apply();
  };
  const openMcpServer = (id: string) => {
    const apply = () => setMcpServerRequest((previous) => ({ id, revision: (previous?.revision ?? 0) + 1 }));
    if (navigate("mcp", apply)) apply();
  };
  const configureDownloadedModel = ({ path, projector }: { path: string; projector?: boolean }) => {
    const cfg = store.getConfig();
    if (!cfg) return;
    // A projector attaches to the default slot's model; a new model may load beside it.
    if (projector) modelSettings.open({ target: { kind: 'default' }, config: { ...cfg, mmproj: path }, section: 'adapters' });
    else modelSettings.open(modelChoiceRequest(cfg, store.status.state, { ...cfg, ...previewExecution(cfg, path), active_model: path }, 'model'));
  };
  const startDefaultSession = async () => {
    const cfg = store.getConfig();
    if (!cfg) return;
    if (!cfg.active_model.trim()) {
      openModels();
      return;
    }
    try {
      await store.start();
    } catch {
      // The store publishes an actionable error banner; keep the shell mounted.
    }
  };
  const stopDefaultSession = async () => {
    try {
      if (serverState === "running" || serverState === "starting") await store.stop();
    } catch {
      // The store publishes an actionable error banner; keep the shell mounted.
    }
  };

  const labelFor = (id: ViewId) => id === 'runtimes' ? executionCopy.manageRuntime : t(navigationEntries.find(item => item.id === id)!.label);
  const serverStatusLabels = useMemo(
    () => (["stopped", "starting", "running", "stopping", "failed", "crashed"] as const).map(state => t(modelStatusKey(state))),
    [t],
  );
  const title = labelFor(view);
  // The header follows one focused session; the palette keeps controlling the default slot.
  const headerSessions = useHeaderSessions({ store, active: api.isNativeRuntimeAvailable(), startDefault: startDefaultSession, stopDefault: stopDefaultSession });
  const focusedSession = headerSessions.focused;
  const focusedLive = isLiveSessionState(focusedSession.state);
  // A stopped default keeps the "Choose model" prompt; a failed named session still names its model.
  const liveModel = (focusedLive || (!focusedSession.isDefault && focusedSession.state !== "stopped")) ? focusedSession.model || undefined : undefined;
  const liveModelName = useModelName(liveModel);
  const trayState = headerTrayState(serverState, focusedSession, headerSessions.liveSessions.length, liveModelName, headerSessions.trayTemplate);
  useEffect(() => {
    if (!api.isNativeRuntimeAvailable() || typeof api.syncTrayState !== 'function') return;
    void api.syncTrayState(locale, trayState.state, trayState.name).catch(() => undefined);
  }, [locale, trayState.state, trayState.name]);
  const runtimeConfig = focusedSession.runtimeConfig;
  const backendLabel = providerDisplayName(providerOf(runtimeConfig ?? {}));
  const isStopAction = serverState === "running" || serverState === "starting";
  const isStoppingOrBusy = serverState === "stopping" || (serverBusy && !isStopAction);
  const serverActionLabel = isStopAction ? t("action.stop") : isStoppingOrBusy ? t("status.working") : t("action.start");
  // A named session in focus, live or failed, is controlled on its own so the
  // action never targets a different model than the header names; otherwise the
  // action is the default slot's.
  const focusedFailed = !focusedSession.isDefault && isErrorSessionState(focusedSession.state);
  const headerTargetsSession = !focusedSession.isDefault && (focusedLive || focusedFailed);
  const focusedBusy = headerSessions.busyIds.has(focusedSession.id);
  const focusedCanStop = focusedSession.state === "running" || focusedSession.state === "starting";
  // A saved failed session is retried; one that was never saved can only be cleared.
  const focusedRetry = focusedFailed && Boolean(focusedSession.definition?.models.primary_model.trim());
  const headerStops = headerTargetsSession ? (focusedFailed ? !focusedRetry : focusedCanStop) : isStopAction;
  const headerStopBlocked = headerStops && (headerTargetsSession || focusedSession.isDefault) && sessionStopBlocked(focusedSession);
  const headerActionLabel = headerTargetsSession
    ? focusedBusy || focusedSession.state === "stopping" ? t("status.working") : focusedRetry ? t("action.start") : t("action.stop")
    : serverActionLabel;
  const canControlHeader = !headerStopBlocked && (headerTargetsSession
    ? !focusedBusy && (focusedFailed || focusedCanStop)
    : Boolean(store.cfg) && !isStoppingOrBusy);
  const headerCopy = headerSessionsCopy[locale];
  // A live named session that was never saved is described from its summary, as the model library does.
  const openHeaderSessionSettings = (session: HeaderSession, section: "model" | "runtime") => {
    if (session.isDefault) { modelSettings.open({ target: { kind: "default" }, section }); return; }
    const cfg = store.getConfig();
    const definition = session.definition ?? (cfg && session.summary ? sessionDefinitionFromStatus(session.summary, cfg) : undefined);
    modelSettings.open({ target: { kind: "session", sessionId: session.id }, section, ...(definition ? { definition } : {}) });
  };
  const headerActionAriaLabel = !liveModelName ? undefined
    : headerStops ? formatHeaderSessionText(headerCopy.stopNamed, { name: liveModelName })
      : focusedRetry ? formatHeaderSessionText(headerCopy.loadNamed, { name: liveModelName }) : undefined;
  const headerActionTitle = headerStopBlocked
    ? formatHeaderSessionText(headerCopy.stopBlocked, { name: liveModelName || headerCopy.defaultTag, count: focusedSession.activeRequests })
    : headerActionAriaLabel;
  const paletteCopy = commandPaletteCopy[locale];
  const isMacPlatform = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
  const paletteShortcut = isMacPlatform ? "⌘K" : "Ctrl K";
  const paletteOptions: AppCommandPaletteOptions = {
    view,
    locale,
    t,
    groupLabels: copy,
    labelFor,
    paletteCopy,
    isMacPlatform,
    isNative: api.isNativeRuntimeAvailable(),
    canControlServer: Boolean(store.cfg) && !isStoppingOrBusy,
    isStopAction,
    serverActionLabel,
    preferences,
    cfg: store.cfg,
    navigate,
    openModels,
    openModelSettingsSection,
    openSessionSettings,
    openSetting,
    openChatThread,
    openRuntimeEngine,
    openInstalledModel,
    openProject,
    openMcpServer,
    startDefaultSession,
    stopDefaultSession,
  };

  const panel = (id: ViewId, children: React.ReactNode) => <section key={id} hidden={view !== id} aria-label={labelFor(id)} className="app-panel-host" data-view={id}>
    <ActivePanelContext.Provider value={view === id}>{visited.has(id) && <PanelBoundary label={t(navigationEntries.find(item => item.id === id)!.label)}><LazyPanel title={labelFor(id)}>{children}</LazyPanel></PanelBoundary>}</ActivePanelContext.Provider>
  </section>;
  // Escape is delegated from descendant disclosures, not handled by the shell itself.
  // eslint-disable-next-line jsx-a11y/no-static-element-interactions
  return <PanelFeedbackProvider><div className={sidebarCollapsed ? "app-shell app-shell--rail" : "app-shell"} onKeyDown={event => { if (event.key !== "Escape" || event.defaultPrevented || !(event.target instanceof Element)) return; const details = event.target.closest<HTMLDetailsElement>("details[open]"); if (details) { event.preventDefault(); details.open = false; details.querySelector("summary")?.focus(); } }}>
    <a href="#main-content" className="app-skip-link">{t("app.skip")}</a>
    <AppSidebar
      view={view}
      labelFor={labelFor}
      navigate={navigate}
      sidebarCollapsed={sidebarCollapsed}
      onToggleSidebar={() => setSidebarCollapsed(current => !current)}
      menuRef={menuRef}
      onCloseMenu={() => setMenuOpen(false)}
    />
    <div className="app-main-column">
      <AppHeader
        menuButtonRef={menuButton}
        menuOpen={menuOpen}
        onOpenMenu={() => setMenuOpen(true)}
        title={title}
        serverState={focusedSession.state}
        statusTone={headerSessions.tone}
        serverStatusLabels={serverStatusLabels}
        sessions={headerSessions}
        liveModel={liveModel}
        liveModelName={liveModelName}
        runtimeConfig={runtimeConfig}
        backendLabel={backendLabel}
        serverActionLabel={headerActionLabel}
        serverActionAriaLabel={headerActionAriaLabel}
        serverActionTitle={headerActionTitle}
        canControlServer={canControlHeader}
        onOpenModels={openModels}
        onOpenSessionSettings={session => openHeaderSessionSettings(session, "model")}
        onOpenRuntimeSettings={() => openHeaderSessionSettings(focusedSession, "runtime")}
        onToggleServer={() => void (headerTargetsSession
          ? focusedRetry ? headerSessions.startSession(focusedSession.id) : headerSessions.stopSession(focusedSession.id)
          : isStopAction ? stopDefaultSession() : startDefaultSession())}
        paletteOpen={paletteOpen}
        paletteTriggerLabel={paletteCopy.trigger}
        paletteShortcut={paletteShortcut}
        onOpenPalette={() => setPaletteOpen(true)}
        onConfigureDownloadedModel={configureDownloadedModel}
        activityHasAttention={hasError || store.bootState === 'native-unavailable'}
        activityHasError={hasError}
        activityErrorText={errorText}
      >
        <PanelFeedback>
          {store.bootState === "native-unavailable" && view !== "chat" && view !== "dashboard" && view !== "logs" && <FeedbackBanner tone="warning" title={t("native.unavailable")}>{t("native.message")}</FeedbackBanner>}
          {hasError && store.bootState !== "native-unavailable" && <FeedbackBanner tone="error" title={t("error.attention")} onDismiss={dismissErrors}
            action={overrideKey ? { label: t("ui.verificationOverride"), disabled: overrideBusy, onClick: acceptOverride } : undefined}><RuntimeFailureDetails error={errorText} log={failureLog} /></FeedbackBanner>}
          {overrideAccepted && !hasError && <FeedbackBanner tone="success" onDismiss={() => setOverrideAccepted(false)}>{t("ui.verificationOverrideDone")}</FeedbackBanner>}
        </PanelFeedback>
        <TaskStrip excludeKinds={["model-launch", "model-download"]} />
        <PanelFeedbackOutlet />
      </AppHeader>
      <div className="app-main-area">
        <AppUpdateNotice onOpenSettings={() => { const requestUpdate = () => setSettingsUpdateRequest(current => current + 1); if (navigate("settings", requestUpdate)) requestUpdate(); }} />
        <main id="main-content" className="app-main" tabIndex={-1}>
          {panel("dashboard", store.bootState === "native-unavailable" ? <div className="app-page-scroll app-runtime-empty"><h1 className="sr-only">{labelFor("dashboard")}</h1><EmptyState title={t("native.unavailable")} description={t("native.message")} /></div> : <DashboardPanel store={store} active={view === "dashboard"} onOpenModels={openModels} onOpenDefaultSettings={() => modelSettings.open({ target: { kind: "default" }, section: "model" })} onOpenSessionSettings={openSessionSettings} onNavigate={navigate} />)}
          {panel("chat", store.bootState === "native-unavailable" ? <div className="app-page-scroll app-runtime-empty"><h1 className="sr-only">{labelFor("chat")}</h1><EmptyState title={t("native.unavailable")} description={t("native.message")} /></div> : <ChatPanel store={store} preferences={preferences} active={view === "chat"} threadRequest={chatThreadRequest} onOpenModels={openModels} onDiscoverModels={() => { navigate('discover'); }} />)}
          {panel("projects", store.cfg ? <ProjectsPanel store={store} projectRequest={projectRequest} onOpenTuning={openTuning} /> : store.bootState === "native-unavailable" ? <div className="app-page-scroll app-runtime-empty"><h1 className="sr-only">{labelFor("projects")}</h1><EmptyState title={t("native.unavailable")} description={t("native.message")} /></div> : <PanelLoading title={labelFor("projects")} />)}
          {panel("models", <ModelWorkspace store={store} active={view === 'models'} section={executionSection} onNavigate={navigate} onSelectModel={selectModel} />)}
          {panel("discover", <DiscoverPanel store={store} active={view === "discover"} onSelectModel={selectModel} onOpenModels={openModels} />)}
          {panel("runtimes", <RuntimesPanel store={store} active={view === "runtimes"} engineRequest={runtimeEngineRequest} onOpenProfiles={openProfiles} onOpenLibrary={() => navigate('models')} />)}
          {panel("benchmark", <BenchPanel store={store} active={view === "benchmark"} />)}
          {panel("logs", store.bootState === "native-unavailable" ? <div className="app-page-scroll app-runtime-empty"><h1 className="sr-only">{labelFor("logs")}</h1><EmptyState title={t("native.unavailable")} description={t("native.message")} /></div> : <LogsPanel store={store} active={view === "logs"} onOpenModels={openModels} onOpenDefaultSettings={() => modelSettings.open({ target: { kind: "default" }, section: "model" })} onOpenSessionSettings={openSessionSettings} />)}
          {panel("api", <DeveloperPanel store={store} onNavigate={navigate} />)}
          {panel("mcp", <McpPanel store={store} serverRequest={mcpServerRequest} />)}
          {panel("settings", <SettingsPanel preferences={preferences} update={updatePreferences} reset={resetAllPreferences} store={store} updateRequest={settingsUpdateRequest} navigationRequest={settingsNavigationRequest} />)}
        </main>
      </div>
    </div>
    <ConfirmDialog
      open={pendingNavigation !== null}
      title={t("common.confirm")}
      description={t("ui.taskLeaveConfirm", { task: normalizeDisplayText(pendingNavigation?.task ?? "") })}
      tone="primary"
      onCancel={() => setPendingNavigation(null)}
      onConfirm={() => {
        if (!pendingNavigation) return;
        setPendingNavigation(null);
        navigate(pendingNavigation.next, undefined, true);
        pendingNavigation.afterConfirm?.();
      }}
    />
    {paletteLoaded && <Suspense fallback={null}>
      <AppCommandPalette
        open={paletteOpen}
        onClose={closePalette}
        modelsDir={store.cfg?.models_dir}
        options={paletteOptions}
      />
    </Suspense>}
  </div></PanelFeedbackProvider>;
}
