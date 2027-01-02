import { useModelName } from '@/shared/components/model/ModelName';
import { lazy, startTransition, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { applyTheme, persistThemeMode, subscribeToSystemTheme } from "@/shared/config/theme";
import "@/styles/app.css";


import * as api from "@/shared/api/index";
import { ipcErrorCode } from "@/shared/api/ipcError";
import { lifecycleErrorHint } from "@/shared/runtime/serverLifecycle";
import { useAppStore } from "@/shared/state/store";
import EmptyState from "@/shared/components/display/EmptyState";
import FeedbackBanner from "@/shared/components/feedback/FeedbackBanner";
import ConfirmDialog from "@/shared/components/feedback/ConfirmDialog";
import type { AppCommandPaletteOptions } from "./components/palette/AppCommandPalette";
import { commandPaletteCopy } from "./copy/commandPaletteCopy";
import TaskStrip from "@/shared/components/tasks/TaskStrip";
import { TaskCancellationProvider } from "@/shared/components/tasks/TaskCancellation";
import { getTaskSnapshot, type AppTask } from "@/shared/state/taskRegistry";
import { useModelDownloadTask } from "@/shared/state/modelDownloadTask";
import { useRuntimeProgressTask } from "@/shared/state/runtimeProgressTask";
import { PanelBoundary } from "@/shared/components/feedback/ErrorBoundary";
import { navigationGroups, navigationText, primaryEntryOf, viewIcons, type ViewId } from "./lib/navigation";
import AppHeader from "./components/header/AppHeader";
import AppMenu from "./components/header/AppMenu";
import SideDialog from "./components/SideDialog";
import StatusPanel from "./components/status/StatusPanel";
import { headerTrayState, isErrorSessionState, isLiveSessionState, useHeaderSessions, type HeaderSession } from "./hooks/useHeaderSessions";
import { useFailedLaunches } from "./hooks/useFailedLaunches";
import { useMediaQuery } from "./hooks/useMediaQuery";
import { headerSessionsCopy } from "./copy/headerSessionsCopy";
import TelemetryProvider from "@/features/dashboard/TelemetryProvider";
import { SectionNavigationContext, type SectionNavigation } from "@/shared/components/navigation/PageFrame";
import McpServerNav from "@/features/mcp/components/McpServerNav";
import { dashboardCopy } from "@/features/dashboard/copy/dashboardCopy";
import ApiServerState from "./components/header/ApiServerState";
import ModelLoadForm from "./components/monitor/ModelLoadForm";
import { modelLoadCopy } from "./copy/modelLoadCopy";
import { sessionDefinitionFromStatus } from "@/shared/runtime/sessionUtils";
import InitialSurface, { SurfaceLoading } from "@/shared/components/feedback/InitialSurface";
import type { SetupChoices } from "@/features/onboarding/Onboarding";
import type { SettingsNavigationRequest } from "@/features/settings/Settings";
import PanelFeedback, { ActivePanelContext, PanelFeedbackProvider, PanelFeedbackOutlet } from "@/shared/components/feedback/PanelFeedback";

import { detectLocale, useI18n } from "@/shared/i18n/i18n";
import { loadPreferences, resetPreferences, savePreferences, type AppPreferences } from "@/shared/config/preferences";
import { applyTypography } from "@/shared/config/typography";
import { modelPathIdentity, normalizeDisplayText } from "@/shared/lib/displayPaths";
import { DraftGuardProvider } from '@/shared/components/feedback/draftGuard';
import { previewExecution } from '@/shared/state/modelExecutionState';
import { useExecutionStore } from '@/features/models/hooks/useExecutionStore';
import { usePendingDeletionCleanup } from '@/features/models/hooks/usePendingDeletionCleanup';
import { executionText } from '@/shared/i18n/copy/executionCopy';
import type { ExecutionSection } from '@/features/models/ModelWorkspace';
import { ModelSettingsProvider } from '@/features/model-settings/ModelSettingsProvider';
import { MANAGE_MODEL_RUNTIMES, modelChoiceRequest, projectorChoiceRequest, useModelSettings } from '@/shared/state/modelSettingsContext';
import { lastModelLaunchRequest, readLastModelLaunch } from '@/shared/state/lastModelLaunch';
import AppUpdateNotice from '@/features/updates/components/AppUpdateNotice';
import RuntimeFailureDetails from '@/shared/components/feedback/RuntimeFailureDetails';

const DashboardPanel = lazy(() => import("@/features/dashboard/Dashboard"));
const ChatPanel = lazy(() => import("@/features/chat/Chat"));
const DiscoverPanel = lazy(() => import("@/features/discover/Discover"));
const DeveloperPanel = lazy(() => import("@/features/developer/Developer"));
const McpPanel = lazy(() => import("@/features/mcp/Mcp"));
const ModelWorkspace = lazy(() => import("@/features/models/ModelWorkspace"));

const BenchPanel = lazy(() => import("@/features/bench/Bench"));
const RuntimesPanel = lazy(() => import("@/features/runtimes/Runtimes"));
const SettingsPanel = lazy(() => import("@/features/settings/Settings"));
// The palette, its search index and data readers load on first open.
const AppCommandPalette = lazy(() => import("./components/palette/AppCommandPalette"));
const navigationEntries = navigationGroups.flatMap(group => group.items);
/** Below this width the menu row and the status panel move into side sheets. */
const WIDE_WINDOW = "(min-width: 1180px)";
const STATUS_HIDDEN_KEY = "aiolm.statusPanelHidden";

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
  const [setupModule, setSetupModule] = useState<typeof import("@/features/onboarding/Onboarding") | null>(null);
  const [setupError, setSetupError] = useState<Error | null>(null);
  const { setLocale, t } = useI18n();
  useEffect(() => {
    if (!needsSetup) return;
    let current = true;
    void import("@/features/onboarding/Onboarding").then(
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
  return <TaskCancellationProvider><ModelSettingsProvider store={store}><TelemetryProvider store={store} active={store.bootState !== "native-unavailable"}><AppShell preferences={preferences} setPreferences={setPreferences} store={store} selectModel={selectModel} /></TelemetryProvider></ModelSettingsProvider></TaskCancellationProvider>;
}

function AppShell({ preferences, setPreferences, store, selectModel }: { preferences: AppPreferences; setPreferences: React.Dispatch<React.SetStateAction<AppPreferences>>; store: ReturnType<typeof useAppStore>; selectModel: (path: string) => Promise<void> }) {
  const modelSettings = useModelSettings()!;
  const { t, locale, setLocale } = useI18n();
  const executionCopy = executionText[locale];
  const [executionSection, setExecutionSection] = useState<{ id: ExecutionSection; revision: number }>({ id: 'setup', revision: 0 });
  const [view, setView] = useState<ViewId>("dashboard");
  const [runtimeEngineRequest, setRuntimeEngineRequest] = useState<{ provider?: api.ProviderId; revision: number }>();
  const [newChatRequest, setNewChatRequest] = useState(0);
  const [chatThreadRequest, setChatThreadRequest] = useState<{ id: string; revision: number } | null>(null);
  const [mcpServerRequest, setMcpServerRequest] = useState<{ id: string | null; revision: number } | null>(null);
  const [modelCount, setModelCount] = useState<number | null>(null);
  const [settingsNavigationRequest, setSettingsNavigationRequest] = useState<SettingsNavigationRequest | null>(null);
  const [visited, setVisited] = useState<Set<ViewId>>(() => new Set(["dashboard"]));
  const [menuOpen, setMenuOpen] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);
  const [logsExpanded, setLogsExpanded] = useState(false);
  const [sessionsShown, setSessionsShown] = useState(false);
  const compact = !useMediaQuery(WIDE_WINDOW, true);
  const systemDark = useMediaQuery("(prefers-color-scheme: dark)", false);
  const [statusHidden, setStatusHidden] = useState(() => {
    try { return window.localStorage.getItem(STATUS_HIDDEN_KEY) === "true"; } catch { return false; }
  });
  useEffect(() => {
    try { window.localStorage.setItem(STATUS_HIDDEN_KEY, String(statusHidden)); } catch { /* ignore storage limits */ }
  }, [statusHidden]);
  const toggleStatusRef = useRef<() => void>(() => undefined);
  // The panel folds away whole: its own button hides it and the header's brings it
  // back. The one that was pressed hands the focus to the other; the shortcut moves
  // it only when it would be lost. WebKit does not focus a button that is pressed.
  const statusAside = useRef<HTMLElement>(null);
  const statusButton = useRef<HTMLButtonElement>(null);
  const focusStatusToggle = useRef(false);
  const foldStatus = (hidden: boolean) => { focusStatusToggle.current = true; setStatusHidden(hidden); };
  toggleStatusRef.current = () => {
    if (compact) { setStatusOpen(current => !current); return; }
    const focused = document.activeElement;
    focusStatusToggle.current = focused !== null && (focused === statusButton.current || Boolean(statusAside.current?.contains(focused)));
    setStatusHidden(current => !current);
  };
  const focusStatusControl = () => (statusAside.current?.querySelector<HTMLElement>("[data-status-toggle]") ?? statusButton.current)?.focus();
  useEffect(() => {
    if (!focusStatusToggle.current) return;
    focusStatusToggle.current = false;
    focusStatusControl();
  }, [statusHidden]);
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
  const menuButton = useRef<HTMLButtonElement>(null);
  // Held here, not in Discover, so a download keeps reporting after the user
  // navigates away from the page that started it.
  useModelDownloadTask();
  useRuntimeProgressTask();
  // A deletion the last run left with references to clean is finished here,
  // whichever page opens first.
  usePendingDeletionCleanup(store);
  const copy = navigationText[locale];
  const compactSheets = useRef({ menuOpen, statusOpen });
  compactSheets.current = { menuOpen, statusOpen };
  useEffect(() => {
    if (compact) return;
    // The buttons that opened the sheets are gone; what replaced each sheet takes the focus.
    const sheets = compactSheets.current;
    if (sheets.menuOpen) document.querySelector<HTMLElement>('.app-header__nav [aria-current="page"]')?.focus();
    else if (sheets.statusOpen) focusStatusControl();
    setMenuOpen(false);
    setStatusOpen(false);
  }, [compact]);
  // The window header and the title bar controls share one row in the workspace.
  useLayoutEffect(() => {
    document.documentElement.dataset.appShell = "";
    return () => { delete document.documentElement.dataset.appShell; };
  }, []);
  // A failed load explains itself in the status panel, so a narrow window opens it.
  const failedLaunchKey = useFailedLaunches();
  const seenLaunchFailures = useRef(new Set<string>());
  useEffect(() => {
    const current = failedLaunchKey ? failedLaunchKey.split(" ") : [];
    const unseen = current.some(key => !seenLaunchFailures.current.has(key));
    seenLaunchFailures.current = new Set(current);
    if (!unseen) return;
    if (compact) { if (!document.querySelector("dialog[open]")) setStatusOpen(true); }
    else setStatusHidden(false);
  }, [failedLaunchKey, compact]);
  const serverBusy = store.busy || store.status.state === "starting" || store.status.state === "stopping";
  const [dismissedRuntimeError, setDismissedRuntimeError] = useState<string | null>(null);
  useEffect(() => { setDismissedRuntimeError(null); }, [store.status.error]);
  const serverState = store.status.state;
  const runtimeError = store.status.error === dismissedRuntimeError ? undefined : store.status.error;
  const errorText = store.bootError || store.actionError || store.statusPollError || runtimeError || "";
  const hasError = Boolean(errorText);
  const actionFailure = !store.bootError && !store.statusPollError && store.actionError && store.actionErrorCause != null
    ? store.actionErrorCause : undefined;
  const statusFailure = !store.bootError && !store.actionError && !store.statusPollError && runtimeError
    ? store.status.error : undefined;
  const failureCause = actionFailure ?? statusFailure;
  const failureCode = actionFailure ? ipcErrorCode(actionFailure) : statusFailure ? store.status.error_code : undefined;
  const failureHint = statusFailure ? lifecycleErrorHint(statusFailure, locale, failureCode) : undefined;
  // A failed launch keeps its runtime log with the error it explains; boot and
  // status-read failures are not about the model process and carry no log.
  const failureLog = (serverState === "failed" || serverState === "crashed") && !store.bootError && !store.statusPollError ? store.status.log_tail : undefined;
  const dismissErrors = () => {
    setDismissedRuntimeError(store.status.error ?? null);
    store.clearErrors();
  };
  const retryGlobalStart = () => {
    const start = store.retryLastStart ? store.retryLastStart() : startDefaultSession();
    void start.catch(() => undefined);
  };
  const canRetryGlobalError = !serverBusy && !store.bootError && !store.statusPollError && store.actionErrorKind !== "stop";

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
  const { fontFamily } = preferences.appearance;
  const { lineSpacing } = preferences.chat;
  useEffect(() => {
    applyTypography(document.documentElement, { appearance: { fontFamily }, chat: { lineSpacing } });
  }, [fontFamily, lineSpacing]);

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
    // Logs open as the enlarged log of the monitor page.
    const showLogs = next === 'logs';
    if (showLogs) next = 'dashboard';
    // Saved sessions are a section of the model page.
    const showSessions = next === 'sessions';
    if (showSessions) next = 'models';
    const executionTarget = next === 'models' ? 'setup' : null;
    const blocking = findTaskBlockingTabLeave(getTaskSnapshot());
    if (!confirmed && blocking && next !== view) {
      setPendingNavigation({ next: showLogs ? 'logs' : showSessions ? 'sessions' : next, task: blocking.label, afterConfirm });
      return false;
    }
    window.dispatchEvent(new Event("aiolm:navigate"));
    sectionFocus.current = null;
    setMenuOpen(false);
    setStatusOpen(false);
    startTransition(() => {
      if (next === 'dashboard') setLogsExpanded(showLogs);
      if (next === 'models') setSessionsShown(showSessions);
      if (executionTarget) setExecutionSection(current => ({ id: executionTarget, revision: current.revision + 1 }));
      setVisited(current => current.has(next) ? current : new Set([...current, next]));
      setView(next);
    });
    return true;
  };
  const navigateRef = useRef(navigate); navigateRef.current = navigate;
  const viewRef = useRef(view); viewRef.current = view;
  /** The section just chosen, whose own button takes over focus once its page is up. */
  const sectionFocus = useRef<string | null>(null);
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
      // The status panel's own sheet closes with the shortcut that opened it.
      const dialogs = document.querySelectorAll("dialog[open]");
      if (dialogs.length > 0 && !(key === "b" && dialogs.length === 1 && dialogs[0]!.matches(".app-status-sheet"))) return;
      if (event.key === ",") {
        event.preventDefault();
        navigateRef.current("settings");
        return;
      }
      if (key === "b") {
        const target = event.target instanceof HTMLElement ? event.target : null;
        if (target && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
        event.preventDefault();
        toggleStatusRef.current();
        return;
      }
      if (key === "n" && viewRef.current === "chat") {
        event.preventDefault();
        setNewChatRequest(current => current + 1);
      }
    };
    window.addEventListener("keydown", onShortcut);
    return () => window.removeEventListener("keydown", onShortcut);
  }, []);
  // With no model loaded, Load model reopens the last launch at its options.
  // Loading another model beside a loaded one starts from the runtime, and
  // while the default slot is loaded it becomes a new session.
  const openModels = () => {
    setStatusOpen(false);
    const cfg = store.getConfig();
    const nothingLoaded = !isLiveSessionState(store.status.state) && headerSessions.liveSessions.length === 0;
    modelSettings.open(
      (cfg && nothingLoaded ? lastModelLaunchRequest(cfg) : null)
        ?? (cfg
          ? modelChoiceRequest(cfg, store.status.state, undefined, 'runtime', true)
          : { target: { kind: 'default' }, section: 'runtime', freshSelection: true }),
    );
  };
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
  // Kept as state, so a chat page that is still loading finds the request when it is up.
  const openNewChat = () => {
    const apply = () => setNewChatRequest(current => current + 1);
    if (navigate("chat", apply)) apply();
  };
  const openRuntimeEngine = (provider: api.ProviderId) => {
    const apply = () => setRuntimeEngineRequest((previous) => ({ provider, revision: (previous?.revision ?? 0) + 1 }));
    if (navigate("runtimes", apply)) apply();
  };
  const openInstalledModel = (path: string, projector: boolean) => {
    configureDownloadedModel({ path, projector });
  };
  /** Opens a saved server, or the form of a new one without an id. */
  const openMcpServer = (id: string | null) => {
    const apply = () => setMcpServerRequest((previous) => ({ id, revision: (previous?.revision ?? 0) + 1 }));
    if (!navigate("mcp", apply)) return false;
    apply();
    return true;
  };
  const configureDownloadedModel = ({ path, projector }: { path: string; projector?: boolean }) => {
    const cfg = store.getConfig();
    if (!cfg) return;
    // A projector attaches to the default slot's model; a new model may load beside it.
    if (projector) modelSettings.open(projectorChoiceRequest(cfg, path));
    else modelSettings.open(modelChoiceRequest(cfg, store.status.state, { ...cfg, ...previewExecution(cfg, path), active_model: path }, 'model'));
  };
  const startDefaultSession = async () => {
    const cfg = store.getConfig();
    if (!cfg) return;
    // The last launch starts as it ran; without one, the startup model setup.
    if (await modelSettings.startLast?.()) return;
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
  // The row of a failed load names its model, so a retry never runs another one.
  const retryDefaultSession = async (model: string) => {
    const same = (path: string | null | undefined) => Boolean(path) && modelPathIdentity(path!) === modelPathIdentity(model);
    if (store.retryLastStart && same(store.failedStartModel?.())) {
      await store.retryLastStart().catch(() => undefined);
    } else if (same(readLastModelLaunch()?.settings.active_model)) {
      await startDefaultSession();
    } else if (same(store.getConfig()?.active_model)) {
      await store.start().catch(() => undefined);
    } else {
      // Its settings are not on record, so the editor opens on the model that failed.
      setStatusOpen(false);
      const cfg = store.getConfig();
      modelSettings.open({ target: { kind: "default" }, section: "model", ...(cfg && model ? { config: { ...cfg, ...previewExecution(cfg, model), active_model: model } } : {}) });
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
  // Chat and the tray follow one focused session; the palette keeps controlling the default slot.
  const headerSessions = useHeaderSessions({ store, active: api.isNativeRuntimeAvailable(), startDefault: startDefaultSession, stopDefault: stopDefaultSession });
  const focusedSession = headerSessions.focused;
  const focusedLive = isLiveSessionState(focusedSession.state);
  // A stopped default keeps the "Choose model" prompt; a failed or crashed session still names its model.
  const liveModel = focusedSession.state !== "stopped" ? focusedSession.model || undefined : undefined;
  const liveModelName = useModelName(liveModel);
  const trayState = headerTrayState(serverState, focusedSession, headerSessions.liveSessions.length, liveModelName, headerSessions.trayTemplate);
  useEffect(() => {
    if (!api.isNativeRuntimeAvailable() || typeof api.syncTrayState !== 'function') return;
    void api.syncTrayState(locale, trayState.state, trayState.name).catch(() => undefined);
  }, [locale, trayState.state, trayState.name]);
  const isStopAction = serverState === "running" || serverState === "starting";
  const isStoppingOrBusy = serverState === "stopping" || (serverBusy && !isStopAction);
  const serverActionLabel = isStopAction ? t("action.stop") : isStoppingOrBusy ? t("status.working") : t("action.start");
  // A live named session that was never saved is described from its summary, as the model library does.
  const openLiveSessionSettings = (session: HeaderSession) => {
    setStatusOpen(false);
    if (session.isDefault) { modelSettings.open({ target: { kind: "default" }, section: "model" }); return; }
    const cfg = store.getConfig();
    const definition = session.definition ?? (cfg && session.summary ? sessionDefinitionFromStatus(session.summary, cfg) : undefined);
    modelSettings.open({ target: { kind: "session", sessionId: session.id }, section: "model", ...(definition ? { definition } : {}) });
  };
  const openLoadedModelSettings = (path: string) => {
    const identity = modelPathIdentity(path);
    const session = headerSessions.liveSessions.find(item => Boolean(item.model) && modelPathIdentity(item.model) === identity);
    if (session) openLiveSessionSettings(session);
    return Boolean(session);
  };
  // A failed action in the status panel is explained there, and in the notices only while the panel is away.
  const statusVisible = compact ? statusOpen : !statusHidden;
  const sessionError = headerSessions.error;
  const [sessionErrorShown, setSessionErrorShown] = useState<string | null>(null);
  if (sessionErrorShown !== sessionError && (statusVisible || !sessionError)) setSessionErrorShown(sessionError);
  const paletteCopy = commandPaletteCopy[locale];
  const isMacPlatform = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
  const paletteShortcut = isMacPlatform ? "⌘K" : "Ctrl K";
  const paletteOptions: AppCommandPaletteOptions = {
    view: view === "dashboard" && logsExpanded ? "logs" : view === "models" && sessionsShown ? "sessions" : view,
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
    liveSessionIds: new Set([...headerSessions.liveSessions.map(session => session.id), ...headerSessions.busyIds]),
    loadSavedSession: headerSessions.startSession,
    openSetting,
    openChatThread,
    openNewChat,
    openRuntimeEngine,
    openInstalledModel,
    openMcpServer,
    startDefaultSession,
    stopDefaultSession,
  };

  const theme = preferences.theme === "system" ? (systemDark ? "dark" : "light") : preferences.theme;
  const toggleTheme = () => updatePreferences({ theme: theme === "dark" ? "light" : "dark" });
  const statusLabel = headerSessionsCopy[locale].panelLabel;
  const statusNeedsAttention = failedLaunchKey !== "" || headerSessions.attentionSessions.some(session => isErrorSessionState(session.state));
  const statusPanel = <StatusPanel
    controller={headerSessions}
    lastModel={readLastModelLaunch()?.settings.active_model || store.cfg?.active_model || ""}
    canStart={Boolean(store.cfg) && !serverBusy}
    onStartLast={() => { void startDefaultSession(); }}
    onOpenModels={openModels}
    onOpenSettings={openLiveSessionSettings}
    onOpenSavedSessions={() => { navigate("sessions"); }}
    onRetryDefault={model => { void retryDefaultSession(model); }}
    sheet={compact}
    onClose={() => { if (compact) setStatusOpen(false); else foldStatus(true); }}
  />;
  const sectionsOf = (id: ViewId): SectionNavigation | null => {
    const entry = primaryEntryOf(id);
    if (entry.id !== "models" && entry.id !== "connections") return null;
    const details: Partial<Record<ViewId, React.ReactNode>> = {
      models: modelCount ?? undefined,
      sessions: store.cfg?.sessions?.length || undefined,
      api: <ApiServerState />,
    };
    const openServer = (server: string | null) => { if (openMcpServer(server)) sectionFocus.current = 'mcp'; };
    return {
      title: copy[entry.id],
      label: copy.sections.replace("{name}", copy[entry.id]),
      items: entry.views.map(item => ({ id: item, icon: viewIcons[item], label: item === 'models' ? copy.library : item === 'discover' ? copy.discover : labelFor(item), detail: details[item], narrowOnly: item === 'mcp' })),
      extra: entry.id === 'connections' && <McpServerNav active={id === 'mcp'} focusTarget={sectionFocus} onOpen={() => { if (navigate('mcp')) sectionFocus.current = 'mcp'; }} onSelect={openServer} onAdd={() => openServer(null)} />,
      current: id === 'models' && sessionsShown ? 'sessions' : id,
      focusTarget: sectionFocus,
      onSelect: next => { if (navigate(next as ViewId)) sectionFocus.current = next; },
    };
  };
  const panel = (id: ViewId, children: React.ReactNode) => <section key={id} hidden={view !== id} aria-label={labelFor(id)} className="app-panel-host" data-view={id}>
    <ActivePanelContext.Provider value={view === id}>{visited.has(id) && <PanelBoundary label={t(navigationEntries.find(item => item.id === id)!.label)}><SectionNavigationContext value={sectionsOf(id)}><LazyPanel title={labelFor(id)}>{children}</LazyPanel></SectionNavigationContext></PanelBoundary>}</ActivePanelContext.Provider>
  </section>;
  // Escape is delegated from descendant disclosures, not handled by the shell itself.
  // eslint-disable-next-line jsx-a11y/no-static-element-interactions
  return <PanelFeedbackProvider><div className="app-shell" onKeyDown={event => { if (event.key !== "Escape" || event.defaultPrevented || !(event.target instanceof Element)) return; const details = event.target.closest<HTMLDetailsElement>("details[open]"); if (details) { event.preventDefault(); details.open = false; details.querySelector("summary")?.focus(); } }}>
    <a href="#main-content" className="app-skip-link">{t("app.skip")}</a>
    <AppHeader
        view={view}
        navigate={next => { navigate(next); }}
        compact={compact}
        menuButtonRef={menuButton}
        menuOpen={menuOpen}
        onOpenMenu={() => setMenuOpen(true)}
        statusButtonRef={statusButton}
        statusShown={!compact && !statusHidden}
        statusOpen={statusOpen}
        statusNeedsAttention={statusNeedsAttention}
        onOpenStatus={() => { if (compact) setStatusOpen(true); else foldStatus(false); }}
        theme={theme}
        onToggleTheme={toggleTheme}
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
          {store.bootState === "native-unavailable" && view !== "chat" && view !== "dashboard" && <FeedbackBanner tone="warning" title={t("native.unavailable")}>{t("native.message")}</FeedbackBanner>}
          {sessionError && !statusVisible && sessionErrorShown !== sessionError && !hasError && store.bootState !== "native-unavailable" && <FeedbackBanner tone="error" onDismiss={headerSessions.clearError}>{sessionError}</FeedbackBanner>}
          {hasError && store.bootState !== "native-unavailable" && <FeedbackBanner tone="error" title={t("error.attention")} onDismiss={dismissErrors}><RuntimeFailureDetails error={errorText} log={failureLog} cause={failureCause} code={failureCode} hint={failureHint} recovery={{
            onOpenModels: openModels,
            onOpenRuntimes: () => { navigate("runtimes"); },
            onOpenApi: () => { navigate("api"); },
            onRetry: canRetryGlobalError ? retryGlobalStart : undefined,
          }} /></FeedbackBanner>}
        </PanelFeedback>
        <TaskStrip excludeKinds={["model-launch", "model-download"]} />
        <PanelFeedbackOutlet />
      </AppHeader>
      <div className="app-body">
      <div className="app-main-area">
        <AppUpdateNotice onOpenSettings={() => { const requestUpdate = () => setSettingsUpdateRequest(current => current + 1); if (navigate("settings", requestUpdate)) requestUpdate(); }} />
        <main id="main-content" className="app-main" tabIndex={-1}>
          {panel("dashboard", store.bootState === "native-unavailable" ? <div className="app-page-scroll app-runtime-empty"><h1 className="sr-only">{labelFor("dashboard")}</h1><EmptyState title={t("native.unavailable")} description={t("native.message")} /></div> : <DashboardPanel logsExpanded={logsExpanded} onLogsExpandedChange={setLogsExpanded} load={{
            title: modelLoadCopy[locale].title,
            note: modelLoadCopy[locale].note,
            actions: <button type="button" className="app-button app-button--secondary" data-icon="search" onClick={() => { navigate("discover"); }}>{dashboardCopy[locale].throughput.findModel}</button>,
            form: <ModelLoadForm store={store} active={view === "dashboard" && !logsExpanded} onOpenModels={openModels} onDiscoverModels={() => { navigate("discover"); }} onOpenEngines={() => { navigate("runtimes"); }}
              empty={{ title: dashboardCopy[locale].throughput.emptyTitle, description: dashboardCopy[locale].throughput.emptyDescription, findModel: dashboardCopy[locale].throughput.findModel, openModels: dashboardCopy[locale].throughput.loadModel }} />,
          }} />)}
          {panel("chat", store.bootState === "native-unavailable" ? <div className="app-page-scroll app-runtime-empty"><h1 className="sr-only">{labelFor("chat")}</h1><EmptyState title={t("native.unavailable")} description={t("native.message")} /></div> : <ChatPanel store={store} preferences={preferences} onPreferencesChange={updatePreferences} active={view === "chat"} preferredSessionId={focusedLive ? focusedSession.id : undefined} threadRequest={chatThreadRequest} newChatRequest={newChatRequest} onOpenModels={openModels} onOpenRuntimes={() => { navigate("runtimes"); }} onOpenApi={() => { navigate("api"); }} onDiscoverModels={() => { navigate('discover'); }} />)}
          {panel("models", <ModelWorkspace store={store} active={view === 'models'} section={executionSection} showSessions={sessionsShown} onNavigate={navigate} onSelectModel={selectModel} onOpenLoadedSettings={openLoadedModelSettings} onModelCount={setModelCount} />)}
          {panel("discover", <DiscoverPanel store={store} active={view === "discover"} onSelectModel={selectModel} onOpenModels={openModels} />)}
          {panel("runtimes", <RuntimesPanel store={store} active={view === "runtimes"} engineRequest={runtimeEngineRequest} onOpenProfiles={openProfiles} />)}
          {panel("benchmark", <BenchPanel store={store} active={view === "benchmark"} />)}
          {panel("api", <DeveloperPanel store={store} onNavigate={navigate} />)}
          {panel("mcp", <McpPanel store={store} serverRequest={mcpServerRequest} />)}
          {panel("settings", <SettingsPanel preferences={preferences} update={updatePreferences} reset={resetAllPreferences} store={store} updateRequest={settingsUpdateRequest} navigationRequest={settingsNavigationRequest} />)}
        </main>
      </div>
      {!compact && !statusHidden && <aside ref={statusAside} className="app-status" aria-label={statusLabel}>{statusPanel}</aside>}
      </div>
    <SideDialog open={compact && menuOpen} label={t("app.primary")} className="app-menu-sheet" returnFocusRef={menuButton} onClose={() => setMenuOpen(false)}>
      <AppMenu view={view} navigate={next => { navigate(next); }} onClose={() => setMenuOpen(false)} theme={theme} onToggleTheme={toggleTheme} />
    </SideDialog>
    <SideDialog open={compact && statusOpen} label={statusLabel} className="app-status-sheet" returnFocusRef={statusButton} onClose={() => setStatusOpen(false)}>{statusPanel}</SideDialog>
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
