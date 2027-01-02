import "./settings.css";
import { normalizeDisplayText } from "@/shared/lib/displayPaths";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import ConfirmDialog from "@/shared/components/feedback/ConfirmDialog";
import Switch from "@/shared/components/controls/Switch";
import StatusBadge from "@/shared/components/display/StatusBadge";
import FeedbackBanner from "@/shared/components/feedback/FeedbackBanner";
import TabNav, { type TabNavItem } from "@/shared/components/controls/TabNav";
import PageFrame, { usePageFrame } from "@/shared/components/navigation/PageFrame";
import ChoiceTabs from "@/shared/components/controls/ChoiceTabs";
import { CustomSelect } from "@/shared/components/controls/CustomSelect";
import Icon from "@/shared/components/display/Icon";
import { getLaunchAtLogin, isNativeRuntimeAvailable, setLaunchAtLogin } from "@/shared/api/index";
import { providerOf } from "@/shared/api/providers";
import { defaultSettingsProfileEntry } from "@/shared/config/profiles/settingsProfiles";
import { localeOptions, useI18n } from "@/shared/i18n/i18n";
import { profileDisplayName } from "@/shared/i18n/copy/profileNames";
import { clearChatWorkspace } from "@/features/chat/lib/history/chatHistory";
import { clearDocumentIndex } from "@/features/chat/lib/context/documentIndex";
import type { AppFontFamily, AppPreferences, ChatBusySubmit, ChatLineSpacing, ChatToolRoundLimit, NotificationPreferences } from "@/shared/config/preferences";
import { appFontFamilyValue, chatLineHeights } from "@/shared/config/typography";
import { preferenceText } from "@/shared/i18n/copy/preferenceCopy";
import { getNotificationPermission, requestNotificationPermission, sendTestNotification, type NotificationPermission } from "@/shared/lib/notifications";
import { useModelSettings } from "@/shared/state/modelSettingsContext";
import type { AppStore } from "@/shared/state/store";
import { useModelName } from "@/shared/components/model/ModelName";
import RuntimeSelectionLabel from "@/shared/components/model/RuntimeSelectionLabel";
import { appliedProfile } from "@/shared/config/profiles/profileEditor";
import AppUpdateSettings from "@/features/updates/components/AppUpdateSettings";
import HfTokenSettings from "./components/HfTokenSettings";
import PersonalizationSettings, { usePersonalizationEditor } from "./components/PersonalizationSettings";
import { personalizationText } from "@/shared/i18n/copy/personalizationCopy";
import { useFlashMessage } from "@/shared/hooks/useFlashMessage";
import { useInitialSurfaceReady } from "@/shared/components/feedback/InitialSurface";
import { chatNewProjectMode, chatSetNewProjectMode, type ChatToolAccessMode } from "@/shared/api/chatTools";
import { isIpcErrorKind } from "@/shared/api/ipcError";
import { chatToolCopy, fillToolCopy } from "@/features/chat/copy/chatToolCopy";
import { autoStartTargetText, closeToTrayText, launchAtLoginText, newProjectModeText, resetText, startApiOnLaunchText } from "./copy/settingsCopy";

export type SettingsSection = "general" | "appearance" | "chat" | "personalization" | "notifications" | "startup" | "advanced";
export type SettingsNavigationRequest = { section: SettingsSection; focusId?: string; revision: number };

interface Props {
  preferences: AppPreferences;
  update: (patch: Partial<AppPreferences>) => void;
  reset: () => void;
  store?: AppStore;
  updateRequest?: number;
  navigationRequest?: SettingsNavigationRequest | null;
}

type Section = SettingsSection;
const SearchContext = createContext("");
const searchText = {
  en: { label: "Search settings", empty: "No settings match your search." },
  ko: { label: "설정 검색", empty: "검색어에 맞는 설정이 없습니다." },
  ja: { label: "設定を検索", empty: "一致する設定はありません。" },
  zh: { label: "搜索设置", empty: "没有匹配的设置。" },
};
// Reset and data deletion sit in their own group, away from everyday preferences.
const dangerText = {
  en: { title: "Reset and delete" },
  ko: { title: "초기화 및 삭제" },
  ja: { title: "リセットと削除" },
  zh: { title: "重置和删除" },
};

const matches = (query: string, ...text: string[]) => !query || text.join(" ").toLocaleLowerCase().includes(query);

/** A settings group; searching shows every group that still contains a matching item. */
function Group({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  // The chosen tab already names the group; only mixed search results need the heading.
  const searching = useContext(SearchContext) !== "";
  return <div className="settings-group" role="group" aria-labelledby={`settings-group-${id}`}>
    <h2 id={`settings-group-${id}`} className={searching ? "settings-group-title" : "sr-only"}>{title}</h2>
    {children}
  </div>;
}

const settingAria = (id: string) => ({ "aria-labelledby": `${id}-label`, "aria-describedby": `${id}-description` });

function Row({ id, label, description, children }: { id: string; label: string; description: string; children: ReactNode }) {
  const query = useContext(SearchContext);
  if (!matches(query, label, description)) return null;
  const labelId = `${id}-label`;
  const descriptionId = `${id}-description`;
  return <div className="settings-row" data-setting=""><div className="settings-copy"><label id={labelId} htmlFor={id}>{label}</label><p id={descriptionId}>{description}</p></div><div className="settings-control">{children}</div></div>;
}

/**
 * A live sample of the setting row directly above it. A captioned frame around a
 * dotted stage keeps first-time users from reading the sample as setting text;
 * the caption also names the figure.
 */
function SettingsPreview({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  const captionId = `${id}-caption`;
  return <figure className="settings-preview" aria-labelledby={captionId}>
    <figcaption id={captionId} className="sr-only">
      {label}
    </figcaption>
    <div className="settings-preview__stage">{children}</div>
  </figure>;
}

/**
 * Launch at login reads and writes the operating system's startup entry
 * directly, so a change made in the OS startup list shows up here too.
 */
function LaunchAtLoginRow({ onSaved }: { onSaved: () => void }) {
  const { locale } = useI18n();
  const copy = launchAtLoginText[locale];
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    getLaunchAtLogin().then(value => { if (current) setEnabled(value); }, (reason: unknown) => {
      if (current) { setEnabled(false); setError(reason instanceof Error ? reason.message : String(reason)); }
    });
    return () => { current = false; };
  }, []);
  const save = async (value: boolean) => {
    setSaving(true); setError(null);
    try {
      setEnabled(await setLaunchAtLogin(value));
      onSaved();
    } catch (reason) { setError(reason instanceof Error ? reason.message : copy.failed); }
    finally { setSaving(false); }
  };
  return <Row id="settings-launch-at-login" label={copy.label} description={copy.description}>
    <div className="settings-control-stack">
      <Switch id="settings-launch-at-login" {...settingAria("settings-launch-at-login")} checked={enabled === true} disabled={enabled === null || saving} onChange={(value) => { void save(value); }} />
      {error && <FeedbackBanner tone="error">{normalizeDisplayText(error)}</FeedbackBanner>}
    </div>
  </Row>;
}

/**
 * The approval mode projects added from now on give their new chats. It is
 * kept natively with the projects, so raising it asks natively first; full
 * access is never a default.
 */
function NewProjectModeRow({ onSaved }: { onSaved: () => void }) {
  const { locale } = useI18n();
  const copy = newProjectModeText[locale];
  const toolCopy = chatToolCopy[locale];
  const [mode, setMode] = useState<ChatToolAccessMode | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    chatNewProjectMode().then(value => { if (current) setMode(value); }, (reason: unknown) => {
      if (current) setError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => { current = false; };
  }, []);
  const save = async (next: ChatToolAccessMode) => {
    setSaving(true); setError(null);
    try {
      setMode(await chatSetNewProjectMode(next));
      onSaved();
    } catch (reason) {
      setError(isIpcErrorKind(reason, "denied") ? toolCopy.modeDeclined
        : fillToolCopy(toolCopy.folderFailed, { error: reason instanceof Error ? reason.message : String(reason) }));
    } finally { setSaving(false); }
  };
  return <Row id="settings-new-project-mode" label={copy.label} description={copy.description}>
    <div className="settings-control-stack">
      <CustomSelect<ChatToolAccessMode> id="settings-new-project-mode" {...settingAria("settings-new-project-mode")} value={mode ?? "ask"} disabled={mode === null || saving}
        options={[{ value: "ask", label: toolCopy.modes.ask }, { value: "workspace", label: toolCopy.modes.workspace }]}
        onChange={(next) => { if (next !== mode) void save(next); }} triggerClassName="settings-select" />
      {error && <FeedbackBanner tone="error">{normalizeDisplayText(error)}</FeedbackBanner>}
    </div>
  </Row>;
}

/** A row whose controls are buttons that keep their own names. */
function ActionRow({ id, label, description, children }: { id: string; label: string; description: string; children: ReactNode }) {
  const query = useContext(SearchContext);
  if (!matches(query, label, description)) return null;
  return <div className="settings-row" data-setting="">
    <div className="settings-copy"><strong id={`${id}-label`}>{label}</strong><p id={`${id}-description`}>{description}</p></div>
    <div className="settings-control settings-actions" role="group" aria-labelledby={`${id}-label`} aria-describedby={`${id}-description`}>{children}</div>
  </div>;
}

/**
 * "Load model on app launch" and the startup setup it loads share one row: the
 * switch, a summary of the saved default configuration, and the buttons that
 * configure or clear it. The switch is an app preference; the setup lives in
 * the backend configuration.
 */
function AutoStartRow({ store, enabled, onChange, onSaved }: { store: AppStore; enabled: boolean; onChange: (value: boolean) => void; onSaved: () => void }) {
  const { locale, t } = useI18n();
  const query = useContext(SearchContext);
  const modelSettings = useModelSettings();
  const copy = autoStartTargetText[locale];
  const cfg = store.cfg!;
  const hasModel = Boolean(cfg.active_model.trim());
  const provider = providerOf(cfg);
  const hasRuntime = provider === "llama.cpp"
    ? Boolean(cfg.active_backend?.trim() && cfg.active_build?.trim())
    : Boolean(cfg.active_runtime?.trim());
  const modelName = useModelName(hasModel ? cfg.active_model : "");
  const applied = hasModel ? appliedProfile(cfg, "default") : undefined;
  const profileEntry = (applied?.profile_id && cfg.settings_profiles?.entries.find((entry) => entry.id === applied.profile_id))
    || (cfg.settings_profiles ? defaultSettingsProfileEntry(cfg.settings_profiles, provider) : undefined);
  const profileLabel = profileEntry ? profileDisplayName(profileEntry, locale) : applied?.profile_name || "";
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState<string | null>(null);

  if (!matches(query, copy.empty, t("settings.autoStart"), t("settings.autoStartDesc"), modelName, profileLabel)) {
    return null;
  }

  const clearStartupTarget = async () => {
    setClearing(true);
    setClearError(null);
    try {
      await store.updateConfig({
        active_provider: "llama.cpp",
        active_model: "",
        active_runtime: "",
        active_backend: "",
        active_build: "",
      });
      onSaved();
    } catch (error) {
      setClearError(error instanceof Error ? error.message : copy.clearFailed);
    } finally {
      setClearing(false);
    }
  };

  const hasSetup = hasModel || hasRuntime;
  return (
    <div className="settings-row settings-auto-start" data-setting="">
      <div className="settings-copy">
        <label id="settings-auto-start-label" htmlFor="settings-auto-start">{t("settings.autoStart")}</label>
        <p id="settings-auto-start-description">{t("settings.autoStartDesc")}</p>
        <p id="settings-auto-start-target" className="settings-auto-start-target">
          {hasSetup ? (
            <>
              <span className="settings-auto-start-line">
                {copy.modelLabel}: {hasModel ? normalizeDisplayText(modelName) : copy.notSet}
              </span>{" "}
              <span className="settings-auto-start-line">
                {copy.runtimeLabel}: {hasRuntime ? <RuntimeSelectionLabel config={cfg} separator=" · " /> : copy.notSet}
              </span>
              {profileLabel ? (
                <>
                  {" "}
                  <span className="settings-auto-start-line">
                    {copy.profileLabel}: {normalizeDisplayText(profileLabel)}
                  </span>
                </>
              ) : null}
            </>
          ) : (
            copy.empty
          )}
        </p>
        {(modelSettings || hasSetup) && <div className="settings-actions" role="group" aria-labelledby="settings-auto-start-label" aria-describedby="settings-auto-start-target">
          {modelSettings && (
            <button
              type="button"
              className="app-button app-button--secondary" data-icon="settings"
              onClick={() => modelSettings.open({ target: { kind: "default" }, section: "runtime", config: cfg })}
            >
              {hasModel ? copy.change : copy.configure}
            </button>
          )}
          {hasSetup && (
            <button
              type="button"
              className="app-button app-button--ghost" data-icon="close"
              disabled={clearing || store.busy || ["starting", "stopping"].includes(store.status.state)}
              onClick={() => { void clearStartupTarget(); }}
            >
              {copy.clear}
            </button>
          )}
        </div>}
        {enabled && (!hasModel || !hasRuntime) && <FeedbackBanner tone="warning">{copy.missingWarning}</FeedbackBanner>}
        {clearError && <FeedbackBanner tone="error">{normalizeDisplayText(clearError)}</FeedbackBanner>}
      </div>
      <div className="settings-control">
        <Switch id="settings-auto-start" aria-labelledby="settings-auto-start-label" aria-describedby="settings-auto-start-description settings-auto-start-target" checked={enabled} onChange={onChange} />
      </div>
    </div>
  );
}

type NotificationFeedback = { tone: "success" | "warning" | "error"; message: string };
const permissionTone = { granted: "success", denied: "danger", default: "neutral", unavailable: "neutral" } as const;

/**
 * Reading notification access does not submit an alert. The operating system
 * may also ask for permission when a test or an enabled category submits one.
 * Categories stay editable even where notifications are unavailable, so the
 * choice is kept for the desktop app.
 */
function NotificationSettings({ preferences, patch }: { preferences: AppPreferences; patch: (next: Partial<AppPreferences>) => void }) {
  const { locale } = useI18n();
  const query = useContext(SearchContext);
  const copy = preferenceText[locale];
  const [permission, setPermission] = useState<NotificationPermission | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<NotificationFeedback | null>(null);
  useEffect(() => {
    let live = true;
    getNotificationPermission().then((next) => { if (live) setPermission(next); }, () => { if (live) setPermission("unavailable"); });
    return () => { live = false; };
  }, []);
  const run = async (action: () => Promise<void>, failure: string) => {
    setBusy(true); setFeedback(null);
    try { await action(); } catch { setFeedback({ tone: "error", message: failure }); } finally { setBusy(false); }
  };
  const request = () => run(async () => { setPermission(await requestNotificationPermission()); }, copy.requestFailed);
  const recheck = () => run(async () => { setPermission(await getNotificationPermission()); }, copy.requestFailed);
  const sendTest = () => run(async () => {
    const sent = await sendTestNotification();
    setFeedback(sent ? { tone: "success", message: copy.testSent } : { tone: "warning", message: copy.testNotAllowed });
  }, copy.testFailed);
  const statusLabel = permission === null ? copy.statusChecking : { granted: copy.statusGranted, denied: copy.statusDenied, default: copy.statusDefault, unavailable: copy.statusUnavailable }[permission];
  const statusLabels = [copy.statusChecking, copy.statusGranted, copy.statusDenied, copy.statusDefault, copy.statusUnavailable];
  const help = permission === "denied" ? copy.deniedHelp : permission === "unavailable" ? copy.unavailableHelp : null;
  // Desktop alerts on Windows need the app identity an installation registers.
  const windowsHelp = permission !== null && permission !== "unavailable" && /Windows/i.test(navigator.userAgent) ? copy.windowsHelp : null;
  const setCategory = (key: keyof NotificationPreferences, value: boolean) => patch({ notifications: { ...preferences.notifications, [key]: value } });
  const showPermission = matches(query, copy.permission, copy.permissionDesc);
  return <>
    {showPermission && <div id="settings-notification-permission" className="settings-row settings-notification-permission" data-setting="">
      <div className="settings-copy">
        <strong id="settings-notification-permission-label">{copy.permission}</strong>
        <p>{copy.permissionDesc}</p>
        {help && <p>{help}</p>}
        {windowsHelp && <p>{windowsHelp}</p>}
      </div>
      <div className="settings-control settings-notification-actions" role="group" aria-labelledby="settings-notification-permission-label">
        <StatusBadge role="status" label={statusLabel} labels={statusLabels} tone={permission ? permissionTone[permission] : "neutral"} />
        {permission === "default" && <button type="button" className="app-button app-button--primary" disabled={busy} onClick={() => { void request(); }}>{copy.allow}</button>}
        {permission === "denied" && <button type="button" className="app-button app-button--secondary" data-icon="refresh" disabled={busy} onClick={() => { void recheck(); }}>{copy.checkAgain}</button>}
        <button type="button" className="app-button app-button--secondary" data-icon="bell" disabled={busy || permission !== "granted"} onClick={() => { void sendTest(); }}>{copy.sendTest}</button>
      </div>
      {feedback && <FeedbackBanner tone={feedback.tone} className="settings-notification-feedback" onDismiss={() => setFeedback(null)}>{feedback.message}</FeedbackBanner>}
    </div>}
    <Row id="settings-notify-chat" label={copy.chatCategory} description={copy.chatCategoryDesc}><Switch id="settings-notify-chat" {...settingAria("settings-notify-chat")} checked={preferences.notifications.chat} onChange={(value) => setCategory("chat", value)} /></Row>
    <Row id="settings-notify-downloads" label={copy.downloadsCategory} description={copy.downloadsCategoryDesc}><Switch id="settings-notify-downloads" {...settingAria("settings-notify-downloads")} checked={preferences.notifications.downloads} onChange={(value) => setCategory("downloads", value)} /></Row>
    <Row id="settings-notify-benchmark" label={copy.benchmarkCategory} description={copy.benchmarkCategoryDesc}><Switch id="settings-notify-benchmark" {...settingAria("settings-notify-benchmark")} checked={preferences.notifications.benchmark} onChange={(value) => setCategory("benchmark", value)} /></Row>
  </>;
}

function isFocusableElement(element: HTMLElement): boolean {
  if (element.hasAttribute("disabled") || element.getAttribute("aria-disabled") === "true") return false;
  if (["BUTTON", "INPUT", "SELECT", "TEXTAREA", "A"].includes(element.tagName)) return true;
  const tabIndex = element.getAttribute("tabindex");
  return tabIndex !== null && tabIndex !== "-1";
}

function focusSettingTarget(focusId?: string): (() => void) | undefined {
  if (!focusId) return undefined;
  const target = document.getElementById(focusId);
  if (!target) return undefined;
  const row = target.closest<HTMLElement>("[data-setting]") ?? target;
  row.scrollIntoView?.({ block: "center" });
  const focusable = isFocusableElement(target)
    ? target
    : target.querySelector<HTMLElement>("button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])");
  focusable?.focus();
  row.classList.add("settings-row--highlighted");
  const timer = window.setTimeout(() => {
    row.classList.remove("settings-row--highlighted");
  }, 1800);
  return () => {
    window.clearTimeout(timer);
    row.classList.remove("settings-row--highlighted");
  };
}

export default function SettingsPanel({ preferences, update, reset, store, updateRequest = 0, navigationRequest = null }: Props) {
  const { t, locale, setLocale } = useI18n();
  const surfaceReady = useInitialSurfaceReady();
  const [section, setSection] = useState<Section>(() => navigationRequest?.section ?? "general");
  const [query, setQuery] = useState("");
  const handledNavRevisionRef = useRef(0);
  useEffect(() => {
    if (!updateRequest || !surfaceReady) return;
    setSection("general");
    setQuery("");
    const frame = window.requestAnimationFrame(() => document.getElementById("settings-check-update")?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [updateRequest, surfaceReady]);
  useEffect(() => {
    if (!navigationRequest || navigationRequest.revision === handledNavRevisionRef.current || !surfaceReady) return;
    handledNavRevisionRef.current = navigationRequest.revision;
    setSection(navigationRequest.section);
    setQuery("");
    let cleanupHighlight: (() => void) | undefined;
    const frame = window.requestAnimationFrame(() => {
      cleanupHighlight = focusSettingTarget(navigationRequest.focusId);
    });
    return () => {
      window.cancelAnimationFrame(frame);
      cleanupHighlight?.();
    };
  }, [navigationRequest, surfaceReady]);
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const search = searchText[locale];
  const [confirmReset, setConfirmReset] = useState(false);
  const resetCopy = resetText[locale];
  const [saveState, showSaved] = useFlashMessage(1800);
  const [confirmWipe, setConfirmWipe] = useState(false);
  const [wiping, setWiping] = useState(false);
  const [wipeResult, setWipeResult] = useState<{ tone: "success" | "error"; message: string } | null>(null);
  const trayCopy = closeToTrayText[locale];
  const prefCopy = preferenceText[locale];
  const personalizationCopy = personalizationText[locale];
  const personalization = usePersonalizationEditor();
  const [trayError, setTrayError] = useState<string | null>(null);
  const [traySaving, setTraySaving] = useState(false);
  // The backend puts the tray icon on screen before it writes the setting, so a
  // machine with no usable tray keeps the saved value it already had.
  const saveCloseToTray = async (value: boolean) => {
    if (!store) return;
    setTraySaving(true); setTrayError(null);
    try {
      await store.updateConfig({ close_to_tray: value });
      showSaved("saved");
    } catch (error) { setTrayError(error instanceof Error ? error.message : trayCopy.failed); }
    finally { setTraySaving(false); }
  };
  const apiLaunchCopy = startApiOnLaunchText[locale];
  const [apiLaunchError, setApiLaunchError] = useState<string | null>(null);
  const [apiLaunchSaving, setApiLaunchSaving] = useState(false);
  // Saved to the backend configuration, which the desktop process reads at
  // launch before any window exists; it takes effect on the next launch.
  const saveStartApiOnLaunch = async (value: boolean) => {
    if (!store) return;
    setApiLaunchSaving(true); setApiLaunchError(null);
    try {
      await store.updateConfig({ start_api_on_launch: value });
      showSaved("saved");
    } catch (error) { setApiLaunchError(error instanceof Error ? error.message : apiLaunchCopy.failed); }
    finally { setApiLaunchSaving(false); }
  };

  const wipeConversationData = async () => {
    setWiping(true);
    setWipeResult(null);
    try {
      // Both stores hold readable content: the workspace keeps message text,
      // the index keeps the extracted document chunks it embedded.
      await clearChatWorkspace(clearDocumentIndex);
      setWipeResult({ tone: "success", message: t("ui.wipeDataDone") });
    } catch (error) {
      setWipeResult({ tone: "error", message: normalizeDisplayText(`${t("ui.wipeDataFailed")}: ${error instanceof Error ? error.message : String(error)}`) });
    } finally {
      setWiping(false);
      setConfirmWipe(false);
    }
  };
  const sections: TabNavItem<Section>[] = [
    { id: "general", icon: <Icon name="window" size={16} />, label: t("settings.general") },
    { id: "appearance", icon: <Icon name="contrast" size={16} />, label: t("settings.appearance") },
    { id: "chat", icon: <Icon name="chat" size={16} />, label: t("settings.chat") },
    { id: "personalization", icon: <Icon name="user" size={16} />, label: personalizationCopy.title },
    { id: "notifications", icon: <Icon name="bell" size={16} />, label: prefCopy.notifications },
    { id: "startup", icon: <Icon name="power" size={16} />, label: t("settings.startup") },
    { id: "advanced", icon: <Icon name="terminal" size={16} />, label: t("settings.advanced") },
  ];
  const patch = (next: Partial<AppPreferences>) => {
    update(next);
    showSaved("saved");
  };
  const restorePreferences = () => {
    reset();
    showSaved("saved");
    setConfirmReset(false);
  };
  const toggle = (key: "enterToSend" | "expandReasoning" | "autoCompact" | "autoTitle", value: boolean) => patch({ chat: { ...preferences.chat, [key]: value } });
  const frame = usePageFrame();
  const bool = (id: string, checked: boolean, onChange: (value: boolean) => void) => <Switch id={id} {...settingAria(id)} checked={checked} onChange={onChange} />;
  const setAutoStart = (value: boolean) => patch({ server: { ...preferences.server, autoStart: value } });

  return <PageFrame frame={frame} className="settings-page" title={t("settings.title")}
    actions={<span className={`settings-save-slot ${saveState === "saved" ? "" : "is-empty"}`} role={saveState === "saved" ? "status" : undefined} aria-live={saveState === "saved" ? "polite" : undefined} aria-hidden={saveState === "saved" ? undefined : true}><StatusBadge label={t("common.saved")} tone="success" /></span>}
    side={<div className="settings-side">
      <div className="app-search-field settings-search">
        <Icon name="search" />
        <input type="search" className="app-input" aria-label={search.label} placeholder={search.label} value={query} onChange={event => setQuery(event.target.value)} />
      </div>
      <TabNav
        items={sections}
        active={section}
        onSelect={(next) => { setSection(next); if (query) setQuery(""); }}
        label={t("settings.title")}
        orientation={frame.wide ? "vertical" : "horizontal"}
        tabId={(id) => `settings-tab-${id}`}
        panelId={() => "settings-tabpanel"}
        className="settings-nav"
      />
    </div>}>
    <div className="settings-layout">
      <SearchContext.Provider value={normalizedQuery}>
      <section className={`settings-content${normalizedQuery ? " is-searching" : ""}`} role="tabpanel" id="settings-tabpanel" aria-labelledby={normalizedQuery ? undefined : `settings-tab-${section}`} aria-label={normalizedQuery ? search.label : undefined} tabIndex={-1}>
        {(normalizedQuery || section === "general") && <Group id="general" title={t("settings.general")}>
          <Row id="settings-language" label={t("settings.language")} description={t("settings.languageDesc")}>
            <CustomSelect id="settings-language" {...settingAria("settings-language")} value={locale} options={localeOptions} onChange={(next) => { setLocale(next); patch({ locale: next }); }} triggerClassName="settings-select" />
          </Row>
          <Row id="settings-density" label={t("settings.density")} description={t("settings.densityDesc")}>
            <ChoiceTabs id="settings-density" {...settingAria("settings-density")} value={preferences.appearance.density} options={[{ value: "comfortable", label: t("settings.comfortable") }, { value: "compact", label: t("settings.compact") }]} onChange={(density) => patch({ appearance: { ...preferences.appearance, density } })} />
          </Row>
          <AppUpdateSettings query={normalizedQuery} />
        </Group>}
        {(normalizedQuery || section === "appearance") && <Group id="appearance" title={t("settings.appearance")}>
          <Row id="settings-theme" label={t("settings.theme")} description={t("settings.themeDesc")}>
            <ChoiceTabs id="settings-theme" {...settingAria("settings-theme")} value={preferences.theme} options={[{ value: "system", icon: "monitor", label: t("theme.system") }, { value: "light", icon: "sun", label: t("theme.light") }, { value: "dark", icon: "moon", label: t("theme.dark") }]} onChange={(theme) => patch({ theme })} />
          </Row>
          <Row id="settings-font-family" label={prefCopy.appFont} description={prefCopy.appFontDesc}>
            <CustomSelect<AppFontFamily> id="settings-font-family" {...settingAria("settings-font-family")} value={preferences.appearance.fontFamily} options={[{ value: "default", label: prefCopy.fontDefault }, { value: "system", label: prefCopy.fontSystem }, { value: "serif", label: prefCopy.fontSerif }]} onChange={(fontFamily) => patch({ appearance: { ...preferences.appearance, fontFamily } })} triggerClassName="settings-select" />
          </Row>
          {!normalizedQuery && <SettingsPreview id="settings-font-family-preview" label={prefCopy.fontPreview}>
            <div className="settings-preview__card" style={{ fontFamily: appFontFamilyValue(preferences.appearance.fontFamily) }}>
              <p className="settings-preview__specimen">{prefCopy.fontPreviewSpecimen}</p>
              <p>{prefCopy.fontPreviewText}</p>
            </div>
          </SettingsPreview>}
          <Row id="settings-reduce-motion" label={t("settings.reduceMotion")} description={t("settings.reduceMotionDesc")}>{bool("settings-reduce-motion", preferences.appearance.reduceMotion, (value) => patch({ appearance: { ...preferences.appearance, reduceMotion: value } }))}</Row>
        </Group>}
        {(normalizedQuery || section === "chat") && <Group id="chat" title={t("settings.chat")}>
          <Row id="settings-enter-to-send" label={t("settings.enterToSend")} description={t("settings.enterToSendDesc")}>{bool("settings-enter-to-send", preferences.chat.enterToSend, (value) => toggle("enterToSend", value))}</Row>
          <Row id="settings-chat-busy-submit" label={prefCopy.busySubmit} description={prefCopy.busySubmitDesc}>
            <CustomSelect<ChatBusySubmit> id="settings-chat-busy-submit" {...settingAria("settings-chat-busy-submit")} value={preferences.chat.busySubmit} options={[{ value: "queue", label: prefCopy.busySubmitQueue }, { value: "steer", label: prefCopy.busySubmitSteer }]} onChange={(busySubmit) => patch({ chat: { ...preferences.chat, busySubmit } })} triggerClassName="settings-select" />
          </Row>
          <Row id="settings-expand-reasoning" label={prefCopy.expandReasoning} description={prefCopy.expandReasoningDesc}>{bool("settings-expand-reasoning", preferences.chat.expandReasoning, (value) => toggle("expandReasoning", value))}</Row>
          <Row id="settings-chat-auto-compact" label={prefCopy.autoCompact} description={prefCopy.autoCompactDesc}>{bool("settings-chat-auto-compact", preferences.chat.autoCompact, (value) => toggle("autoCompact", value))}</Row>
          <Row id="settings-chat-auto-title" label={prefCopy.autoTitle} description={prefCopy.autoTitleDesc}>{bool("settings-chat-auto-title", preferences.chat.autoTitle, (value) => toggle("autoTitle", value))}</Row>
          <Row id="settings-chat-tool-round-limit" label={prefCopy.toolRoundLimit} description={prefCopy.toolRoundLimitDesc}>
            <CustomSelect<ChatToolRoundLimit>
              id="settings-chat-tool-round-limit"
              {...settingAria("settings-chat-tool-round-limit")}
              value={preferences.chat.toolRoundLimit}
              options={[
                { value: 25, label: prefCopy.toolRoundLimit25 },
                { value: 50, label: prefCopy.toolRoundLimit50 },
                { value: 100, label: prefCopy.toolRoundLimit100 },
                { value: 0, label: prefCopy.toolRoundLimitUnlimited },
              ]}
              onChange={(toolRoundLimit) => patch({ chat: { ...preferences.chat, toolRoundLimit } })}
              triggerClassName="settings-select"
            />
          </Row>
          <Row id="settings-chat-line-spacing" label={prefCopy.lineSpacing} description={prefCopy.lineSpacingDesc}>
            <CustomSelect<ChatLineSpacing> id="settings-chat-line-spacing" {...settingAria("settings-chat-line-spacing")} value={preferences.chat.lineSpacing} options={[{ value: "compact", label: prefCopy.lineSpacingCompact }, { value: "normal", label: prefCopy.lineSpacingNormal }, { value: "relaxed", label: prefCopy.lineSpacingRelaxed }]} onChange={(lineSpacing) => patch({ chat: { ...preferences.chat, lineSpacing } })} triggerClassName="settings-select" />
          </Row>
          {!normalizedQuery && <SettingsPreview id="settings-chat-line-spacing-preview" label={prefCopy.lineSpacingPreview}>
            <div className="settings-preview__chat" style={{ lineHeight: chatLineHeights[preferences.chat.lineSpacing].prose }}>
              <p className="settings-preview__bubble settings-preview__bubble--user">{prefCopy.lineSpacingPreviewQuestion}</p>
              <p className="settings-preview__bubble settings-preview__bubble--reply">{prefCopy.lineSpacingPreviewText}</p>
            </div>
          </SettingsPreview>}
          {isNativeRuntimeAvailable() && <NewProjectModeRow onSaved={() => showSaved("saved")} />}
        </Group>}
        {(normalizedQuery || section === "personalization") && <Group id="personalization" title={personalizationCopy.title}>
          <PersonalizationSettings editor={personalization} query={normalizedQuery} instructionSources={preferences.personalization.instructionSources}
            onInstructionSourcesChange={instructionSources => patch({ personalization: { ...preferences.personalization, instructionSources } })}
            autoSkills={preferences.personalization.autoSkills}
            onAutoSkillsChange={autoSkills => patch({ personalization: { ...preferences.personalization, autoSkills } })} />
        </Group>}
        {(normalizedQuery || section === "notifications") && <Group id="notifications" title={prefCopy.notifications}>
          <NotificationSettings preferences={preferences} patch={patch} />
        </Group>}
        {(normalizedQuery || section === "startup") && <Group id="startup" title={t("settings.startup")}>
          {isNativeRuntimeAvailable() && <LaunchAtLoginRow onSaved={() => showSaved("saved")} />}
          {isNativeRuntimeAvailable() && store?.cfg
            ? <AutoStartRow store={store} enabled={preferences.server.autoStart} onChange={setAutoStart} onSaved={() => showSaved("saved")} />
            : <Row id="settings-auto-start" label={t("settings.autoStart")} description={t("settings.autoStartDesc")}>{bool("settings-auto-start", preferences.server.autoStart, setAutoStart)}</Row>}
          {isNativeRuntimeAvailable() && store?.cfg && <Row id="settings-start-api-on-launch" label={apiLaunchCopy.label} description={apiLaunchCopy.description}>
            <div className="settings-control-stack">
              <Switch id="settings-start-api-on-launch" {...settingAria("settings-start-api-on-launch")} checked={store.cfg.start_api_on_launch === true} disabled={apiLaunchSaving} onChange={(value) => { void saveStartApiOnLaunch(value); }} />
              {apiLaunchError && <FeedbackBanner tone="error">{normalizeDisplayText(apiLaunchError)}</FeedbackBanner>}
            </div>
          </Row>}
          {isNativeRuntimeAvailable() && store?.cfg && <Row id="settings-close-to-tray" label={trayCopy.label} description={trayCopy.description}>
            <div className="settings-control-stack">
              <Switch id="settings-close-to-tray" {...settingAria("settings-close-to-tray")} checked={store.cfg.close_to_tray !== false} disabled={traySaving} onChange={(value) => { void saveCloseToTray(value); }} />
              {trayError && <FeedbackBanner tone="error">{normalizeDisplayText(trayError)}</FeedbackBanner>}
            </div>
          </Row>}
          {isNativeRuntimeAvailable() && <div className="settings-note"><strong>{t("ui.exitCleanupTitle")}</strong><p>{t("ui.exitCleanupDescription")}</p></div>}
        </Group>}
        {(normalizedQuery || section === "advanced") && <Group id="advanced" title={t("settings.advanced")}>
          {isNativeRuntimeAvailable() && <HfTokenSettings query={normalizedQuery} />}
          <div className="settings-danger-zone" role="group" aria-labelledby="settings-danger-title">
            <h3 id="settings-danger-title" className="sr-only">{dangerText[locale].title}</h3>
            <ActionRow id="settings-reset" label={t("settings.resetAction")} description={resetCopy.description}>
              <button id="settings-reset-action" type="button" className="app-button app-button--secondary" data-icon="reset" onClick={() => setConfirmReset(true)}>{t("settings.resetAction")}</button>
            </ActionRow>
            <ActionRow id="settings-wipe" label={t("ui.wipeDataTitle")} description={t("ui.wipeDataDescription")}>
              <button id="settings-wipe-action" type="button" className="app-button app-button--danger" data-icon="delete" disabled={wiping} onClick={() => setConfirmWipe(true)}>{t("ui.wipeDataAction")}</button>
            </ActionRow>
            {wipeResult && <FeedbackBanner tone={wipeResult.tone} className="settings-row-feedback">{wipeResult.message}</FeedbackBanner>}
          </div>
          {!isNativeRuntimeAvailable() && <div className="settings-note"><strong>{t("settings.nativeTitle")}</strong><p>{t("settings.nativeMessage")}</p></div>}
        </Group>}
      </section>
      {normalizedQuery && <p className="settings-no-results" role="status">{search.empty}</p>}
      </SearchContext.Provider>
    </div>
    <ConfirmDialog
      open={confirmWipe}
      title={t("ui.wipeDataConfirmTitle")}
      description={t("ui.wipeDataConfirmBody")}
      confirmLabel={t("ui.wipeDataAction")}
      cancelLabel={t("common.cancel")}
      busy={wiping}
      onConfirm={() => void wipeConversationData()}
      onCancel={() => { if (!wiping) setConfirmWipe(false); }}
    />
    <ConfirmDialog open={confirmReset} title={resetCopy.confirmTitle} description={resetCopy.description} confirmLabel={t("settings.resetAction")} confirmIcon="reset" onConfirm={restorePreferences} onCancel={() => setConfirmReset(false)} />
  </PageFrame>;
}
