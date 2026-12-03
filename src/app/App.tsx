import { useModelName } from '../shared/ui/ModelName';
import ModelIcon from '../shared/ui/ModelIcon';
import StableLabel from "../shared/ui/StableLabel";
import { version } from '../../package.json';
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
import CommandPalette, { type CommandPaletteItem } from "../shared/ui/CommandPalette";
import { commandPaletteCopy } from "../shared/i18n/commandPaletteCopy";
import ActivityCenter from "../shared/ui/ActivityCenter";
import DownloadsCenter from "../shared/ui/DownloadsCenter";
import LaunchStatusCenter from "../shared/ui/LaunchStatusCenter";
import TaskStrip from "../shared/ui/TaskStrip";
import { TaskCancellationProvider } from "../shared/ui/TaskCancellation";
import { getTaskSnapshot, type AppTask } from "../shared/state/taskRegistry";
import { useModelDownloadTask } from "../shared/state/modelDownloadTask";
import { useRuntimeProgressTask } from "../shared/state/runtimeProgressTask";
import { PanelBoundary } from "../shared/ui/ErrorBoundary";
import { AioMark } from "../shared/ui/AppIcons";
import { navigationGroups, navigationText, type ViewId } from "./navigation";
import InitialSurface, { SurfaceLoading } from "../shared/ui/InitialSurface";
import type { SetupChoices } from "../features/onboarding/Onboarding";
import PanelFeedback, { ActivePanelContext, PanelFeedbackProvider, PanelFeedbackOutlet } from "../shared/ui/PanelFeedback";

import { detectLocale, useI18n } from "../shared/i18n/i18n";
import RuntimeSelectionLabel from '../shared/ui/RuntimeSelectionLabel';
import { providerDisplayName, providerOf } from '../shared/api/providers';
import { loadPreferences, resetPreferences, savePreferences, type AppPreferences } from "../shared/config/preferences";
import { applyTypography } from "../shared/config/typography";
import { normalizeDisplayPath, normalizeDisplayText } from "../shared/lib/displayPaths";
import { DraftGuardProvider } from '../shared/state/draftGuard';
import { previewExecution } from '../shared/state/modelExecutionState';
import { useExecutionStore } from '../features/models/useExecutionStore';
import { executionText } from '../shared/i18n/executionI18n';
import type { ExecutionSection } from '../features/models/ModelWorkspace';
import { ModelSettingsProvider, useModelSettings, MANAGE_MODEL_RUNTIMES } from '../features/model-settings/ModelSettingsProvider';
import { modelActions } from '../shared/i18n/modelActions';
import AppUpdateNotice from '../features/updates/AppUpdateNotice';
import { loadedModelPath } from '../shared/runtime/loadedModel';
import RuntimeFailureDetails from '../shared/ui/RuntimeFailureDetails';

const ChatPanel = lazy(() => import("../features/chat/Chat"));
const DiscoverPanel = lazy(() => import("../features/discover/Discover"));
const DeveloperPanel = lazy(() => import("../features/developer/Developer"));
const McpPanel = lazy(() => import("../features/mcp/Mcp"));
const ModelWorkspace = lazy(() => import("../features/models/ModelWorkspace"));

const BenchPanel = lazy(() => import("../features/bench/Bench"));
const RuntimesPanel = lazy(() => import("../features/runtimes/Runtimes"));
const ProjectsPanel = lazy(() => import("../features/projects/Projects"));
const SettingsPanel = lazy(() => import("../features/settings/Settings"));
const navigationEntries = navigationGroups.flatMap(group => group.items);
const EMPTY_PALETTE_ITEMS: CommandPaletteItem[] = [];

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
  const modelCopy = modelActions(locale);
  const executionCopy = executionText[locale];
  const [executionSection, setExecutionSection] = useState<{ id: ExecutionSection; revision: number }>({ id: 'setup', revision: 0 });
  const [view, setView] = useState<ViewId>("chat");
  const [runtimeEngineRequest, setRuntimeEngineRequest] = useState<{ revision: number }>();
  const [visited, setVisited] = useState<Set<ViewId>>(() => new Set(["chat"]));
  const [menuOpen, setMenuOpen] = useState(false);
  // Desktop-only rail state; the mobile drawer always shows full labels.
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try { return window.localStorage.getItem("aiolm.sidebarCollapsed") === "true"; } catch { return false; }
  });
  useEffect(() => {
    try { window.localStorage.setItem("aiolm.sidebarCollapsed", String(sidebarCollapsed)); } catch { /* ignore storage limits */ }
  }, [sidebarCollapsed]);
  const [settingsUpdateRequest, setSettingsUpdateRequest] = useState(0);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const paletteOpenRef = useRef(paletteOpen);
  paletteOpenRef.current = paletteOpen;
  const closePalette = useCallback(() => setPaletteOpen(false), []);
  const [pendingNavigation, setPendingNavigation] = useState<{ next: ViewId; task: string; afterConfirm?: () => void } | null>(null);
  const confirmedRuntimeEvents = useRef(new WeakSet<Event>());
  const menuRef = useRef<HTMLDialogElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  // Held here, not in Discover, so a download keeps reporting after the user
  // navigates away from the page that started it.
  useModelDownloadTask();
  useRuntimeProgressTask();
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
  const openModels = () => { modelSettings.open({ target: { kind: 'default' }, section: 'model' }); };
  const openTuning = () => { navigate("tuning"); };
  const openProfiles = () => { navigate("profiles"); };
  const configureDownloadedModel = ({ path, projector }: { path: string; projector?: boolean }) => {
    const cfg = store.getConfig();
    if (!cfg) return;
    const config = projector
      ? { ...cfg, mmproj: path }
      : { ...cfg, ...previewExecution(cfg, path), active_model: path };
    modelSettings.open({
      target: { kind: 'default' },
      config,
      section: projector ? 'adapters' : 'model',
    });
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
  const liveModel = ['running', 'starting', 'stopping'].includes(serverState) ? loadedModelPath(store.status) || undefined : undefined;
  const liveModelName = useModelName(liveModel);
  useEffect(() => {
    if (!api.isNativeRuntimeAvailable() || typeof api.syncTrayState !== 'function') return;
    void api.syncTrayState(locale, serverState, liveModelName || null).catch(() => undefined);
  }, [locale, serverState, liveModelName]);
  const runtimeConfig = liveModel ? { ...store.cfg, ...store.status.execution, ...(store.status.engine ? { active_provider: store.status.engine.provider, active_runtime: store.status.engine.runtime_id } : {}) } : store.cfg;
  const backendLabel = providerDisplayName(providerOf(runtimeConfig ?? {}));
  const isStopAction = serverState === "running" || serverState === "starting";
  const isStoppingOrBusy = serverState === "stopping" || (serverBusy && !isStopAction);
  const serverActionLabel = isStopAction ? t("action.stop") : isStoppingOrBusy ? t("status.working") : t("action.start");
  const paletteCopy = commandPaletteCopy[locale];
  const isMacPlatform = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
  const paletteShortcut = isMacPlatform ? "⌘K" : "Ctrl K";
  const paletteItems: CommandPaletteItem[] = paletteOpen
    ? [
        ...navigationGroups.flatMap((group) =>
          group.items.map((item) => ({
            id: `view:${item.id}`,
            label: labelFor(item.id),
            group: "views" as const,
            keywords: `${item.id} ${copy[group.id]}`,
            shortcut: item.id === "settings" ? (isMacPlatform ? "⌘," : "Ctrl ,") : undefined,
            current: view === item.id,
            onSelect: () => { navigate(item.id); },
          })),
        ),
        {
          id: "action:new-chat",
          label: paletteCopy.actionNewChat,
          group: "actions",
          keywords: "chat thread new conversation",
          shortcut: isMacPlatform ? "⌘N" : "Ctrl N",
          onSelect: () => {
            const startNewChat = () => {
              window.setTimeout(() => window.dispatchEvent(new CustomEvent("aiolm:chat-new-thread")), 0);
            };
            if (navigate("chat", startNewChat)) startNewChat();
          },
        },
        {
          id: "action:select-model",
          label: paletteCopy.actionChooseModel,
          group: "actions",
          keywords: "model switch open",
          onSelect: openModels,
        },
        {
          id: "action:runtime-settings",
          label: paletteCopy.actionManageRuntime,
          group: "actions",
          keywords: "runtime gpu backend settings",
          onSelect: () => { modelSettings.open({ target: { kind: "default" }, section: "runtime" }); },
        },
        {
          id: "action:open-tuning",
          label: paletteCopy.actionOpenTuning,
          group: "actions",
          keywords: "tuning memory context threads",
          onSelect: openTuning,
        },
        {
          id: "action:open-profiles",
          label: paletteCopy.actionOpenProfiles,
          group: "actions",
          keywords: "profiles presets",
          onSelect: openProfiles,
        },
        {
          id: "action:open-lora",
          label: paletteCopy.actionOpenLora,
          group: "actions",
          keywords: "lora adapter projector mmproj draft",
          onSelect: () => { navigate("lora"); },
        },
        {
          id: "action:toggle-server",
          label: serverActionLabel,
          group: "actions",
          keywords: "server start stop model run",
          disabled: !store.cfg || isStoppingOrBusy,
          onSelect: () => { void (isStopAction ? stopDefaultSession() : startDefaultSession()); },
        },
        {
          id: "action:toggle-sidebar",
          label: paletteCopy.actionToggleSidebar,
          group: "actions",
          keywords: "sidebar navigation rail collapse expand",
          shortcut: isMacPlatform ? "⌘B" : "Ctrl B",
          onSelect: () => { setSidebarCollapsed((current) => !current); },
        },
      ]
    : EMPTY_PALETTE_ITEMS;


  const brand = <div className="aiolm-brand"><AioMark /><strong>AioLM</strong></div>;
  // In the collapsed rail the labels stay in the accessibility tree (visually
  // hidden by CSS) and surface as tooltips, so every destination keeps its name.
  const navigation = (rail: boolean) => <nav aria-label={t("app.primary")} className="aiolm-navigation">
    {navigationGroups.map(group => <section key={group.id} className="aiolm-nav-group" data-navigation-group={group.id}>
      <h2>{copy[group.id]}</h2>
      {group.items.map(item => <button key={item.id} type="button" data-view-target={item.id} aria-current={view === item.id ? "page" : undefined} className="app-nav-item aiolm-nav-link" title={rail ? labelFor(item.id) : undefined} onClick={() => navigate(item.id)}>
        <svg aria-hidden="true" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={item.icon} /></svg><span>{labelFor(item.id)}</span>
      </button>)}
    </section>)}
  </nav>;
  const sidebarToggleLabel = sidebarCollapsed ? copy.expandSidebar : copy.collapseSidebar;
  const panel = (id: ViewId, children: React.ReactNode) => <section key={id} hidden={view !== id} aria-label={labelFor(id)} className="app-panel-host" data-view={id}>
    <ActivePanelContext.Provider value={view === id}>{visited.has(id) && <PanelBoundary label={t(navigationEntries.find(item => item.id === id)!.label)}><LazyPanel title={labelFor(id)}>{children}</LazyPanel></PanelBoundary>}</ActivePanelContext.Provider>
  </section>;
  // Escape is delegated from descendant disclosures, not handled by the shell itself.
  // eslint-disable-next-line jsx-a11y/no-static-element-interactions
  return <PanelFeedbackProvider><div className={sidebarCollapsed ? "app-shell app-shell--rail" : "app-shell"} onKeyDown={event => { if (event.key !== "Escape" || event.defaultPrevented || !(event.target instanceof Element)) return; const details = event.target.closest<HTMLDetailsElement>("details[open]"); if (details) { event.preventDefault(); details.open = false; details.querySelector("summary")?.focus(); } }}>
    <a href="#main-content" className="app-skip-link">{t("app.skip")}</a>
    <aside id="aiolm-sidebar" className="aiolm-sidebar">
      <div className="aiolm-sidebar-heading">{brand}<button type="button" className="app-icon-button aiolm-sidebar-toggle" aria-label={sidebarToggleLabel} title={sidebarToggleLabel} aria-expanded={!sidebarCollapsed} aria-controls="aiolm-sidebar" onClick={() => setSidebarCollapsed(current => !current)}><svg aria-hidden="true" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={sidebarCollapsed ? "M4 4h16v16H4V4Z M9 4v16M13 9l3 3-3 3" : "M4 4h16v16H4V4Z M9 4v16M16 9l-3 3 3 3"} /></svg></button></div>
      {navigation(sidebarCollapsed)}
      <div className="aiolm-sidebar-footer"><span className="aiolm-sidebar-footer__label">{copy.local}</span><span>v{version}</span></div>
    </aside>
    <dialog ref={menuRef} className="aiolm-drawer" aria-label={t("app.primary")} onCancel={event => { event.preventDefault(); setMenuOpen(false); }}>
      <div className="aiolm-drawer-sheet"><div className="aiolm-drawer-heading">{brand}<button type="button" className="app-icon-button" aria-label={copy.closeMenu} onClick={() => setMenuOpen(false)}><svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="M3 3 9 9M9 3 3 9" /></svg></button></div>{navigation(false)}</div>
    </dialog>
    <div className="app-main-column">
      <header className="aiolm-header">
        <div className="aiolm-heading"><button ref={menuButton} type="button" className="app-icon-button aiolm-menu-trigger" aria-label={copy.openMenu} aria-expanded={menuOpen} onClick={() => setMenuOpen(true)}><svg aria-hidden="true" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7"><path d="M4 6h16M4 12h16M4 18h16" /></svg></button><span className="aiolm-location">{title}</span></div>
        <div className="aiolm-runtime-context" role="group" aria-label={modelCopy.defaultScope}>
          <LaunchStatusCenter
            statusLabel={t(modelStatusKey(serverState))}
            statusLabels={serverStatusLabels}
            statusTone={serverState === 'running' ? 'success' : serverState === 'failed' || serverState === 'crashed' ? 'danger' : serverState === 'starting' || serverState === 'stopping' ? 'warning' : 'neutral'}
            serverStarting={serverState === 'starting'}
          />
          <button type="button" className="app-button app-button--ghost aiolm-context-model" aria-label={liveModel ? `${modelCopy.choose}: ${liveModelName}` : modelCopy.choose} title={liveModel ? normalizeDisplayPath(liveModel) : modelCopy.choose} onClick={openModels}>{liveModel && <ModelIcon model={liveModel} />}<span className="aiolm-context-label">{liveModelName || modelCopy.choose}</span><svg aria-hidden="true" className="aiolm-context-chevron" viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="m6 8 4 4 4-4" /></svg></button>
          <button type="button" className="app-button app-button--ghost aiolm-context-runtime" aria-label={modelCopy.settings} title={liveModel ? backendLabel : modelCopy.settings} onClick={() => modelSettings.open({ target: { kind: 'default' }, section: 'runtime' })}><span className="aiolm-context-label"><RuntimeSelectionLabel config={runtimeConfig} separator=" · " /></span><svg aria-hidden="true" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M4 7h10M18 7h2M4 17h4M12 17h8" /><circle cx="16" cy="7" r="2" /><circle cx="10" cy="17" r="2" /></svg></button>
          <button
            type="button"
            className="app-button app-button--secondary aiolm-context-action"
            disabled={!store.cfg || isStoppingOrBusy}
            onClick={() => void (isStopAction ? stopDefaultSession() : startDefaultSession())}
          >
            <StableLabel value={serverActionLabel} labels={[t("action.start"), t("action.stop"), t("status.working")]} />
          </button>
        </div>
        <div className="aiolm-header-end">
          <div className="aiolm-header-utilities">
            <button
              type="button"
              className="app-button app-button--ghost app-button--sm aiolm-palette-trigger"
              aria-haspopup="dialog"
              aria-expanded={paletteOpen}
              title={`${paletteCopy.trigger} (${paletteShortcut})`}
              onClick={() => setPaletteOpen(true)}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                width="15"
                height="15"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M21 21l-4.35-4.35" />
                <circle cx="11" cy="11" r="7" />
              </svg>
              <span className="aiolm-palette-trigger__label">{paletteCopy.trigger}</span>
              <kbd className="aiolm-kbd" aria-hidden="true">{paletteShortcut}</kbd>
            </button>
            <DownloadsCenter onConfigureModel={configureDownloadedModel} />
            <ActivityCenter hasActivity={hasError || store.bootState === 'native-unavailable'} title={t("ui.taskStripTitle")} attentionMessage={t("error.attention")} globalError={hasError} globalAttentionKeys={errorText ? [errorText] : undefined}>
              <PanelFeedback>
                {store.bootState === "native-unavailable" && view !== "chat" && <FeedbackBanner tone="warning" title={t("native.unavailable")}>{t("native.message")}</FeedbackBanner>}
                {hasError && store.bootState !== "native-unavailable" && <FeedbackBanner tone="error" title={t("error.attention")} onDismiss={dismissErrors}
                  action={overrideKey ? { label: t("ui.verificationOverride"), disabled: overrideBusy, onClick: acceptOverride } : undefined}><RuntimeFailureDetails error={errorText} log={failureLog} /></FeedbackBanner>}
                {overrideAccepted && !hasError && <FeedbackBanner tone="success" onDismiss={() => setOverrideAccepted(false)}>{t("ui.verificationOverrideDone")}</FeedbackBanner>}
              </PanelFeedback>
              <TaskStrip excludeKinds={["model-launch", "model-download"]} />
              <PanelFeedbackOutlet />
            </ActivityCenter>
          </div>
        </div>
      </header>
      <div className="app-main-area">
        <AppUpdateNotice onOpenSettings={() => { const requestUpdate = () => setSettingsUpdateRequest(current => current + 1); if (navigate("settings", requestUpdate)) requestUpdate(); }} />
        <main id="main-content" className="app-main" tabIndex={-1}>
          {panel("chat", store.bootState === "native-unavailable" ? <div className="app-page-scroll app-runtime-empty"><h1 className="sr-only">{labelFor("chat")}</h1><EmptyState title={t("native.unavailable")} description={t("native.message")} /></div> : <ChatPanel store={store} preferences={preferences} active={view === "chat"} onOpenModels={openModels} onDiscoverModels={() => { navigate('discover'); }} />)}
          {panel("projects", store.cfg ? <ProjectsPanel store={store} onOpenTuning={openTuning} /> : store.bootState === "native-unavailable" ? <div className="app-page-scroll app-runtime-empty"><h1 className="sr-only">{labelFor("projects")}</h1><EmptyState title={t("native.unavailable")} description={t("native.message")} /></div> : <PanelLoading title={labelFor("projects")} />)}
          {panel("models", <ModelWorkspace store={store} active={view === 'models'} section={executionSection} onNavigate={navigate} onSelectModel={selectModel} />)}
          {panel("discover", <DiscoverPanel store={store} active={view === "discover"} onSelectModel={selectModel} onOpenModels={openModels} />)}
          {panel("runtimes", <RuntimesPanel store={store} active={view === "runtimes"} engineRequest={runtimeEngineRequest} onOpenProfiles={openProfiles} onOpenLibrary={() => navigate('models')} />)}
          {panel("benchmark", <BenchPanel store={store} active={view === "benchmark"} />)}
          {panel("api", <DeveloperPanel store={store} onNavigate={navigate} />)}
          {panel("mcp", <McpPanel store={store} />)}
          {panel("settings", <SettingsPanel preferences={preferences} update={updatePreferences} reset={resetAllPreferences} store={store} updateRequest={settingsUpdateRequest} />)}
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
    <CommandPalette
      open={paletteOpen}
      items={paletteItems}
      onClose={closePalette}
    />
  </div></PanelFeedbackProvider>;
}
