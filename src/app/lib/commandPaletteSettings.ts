import type { SettingsNavigationRequest, SettingsSection } from "@/features/settings/Settings";
import { closeToTrayText, launchAtLoginText, startApiOnLaunchText } from "@/features/settings/copy/settingsCopy";
import { updateText } from "@/features/updates/copy/updateCopy";
import type { AppConfig } from "@/shared/api/types";
import type { AppPreferences } from "@/shared/config/preferences";
import type { CommandPaletteCopy } from "../copy/commandPaletteCopy";
import { controlChoiceCopy } from "@/shared/i18n/copy/controlChoiceCopy";
import { hfTokenCopy } from "@/shared/i18n/copy/hfTokenCopy";
import { localeOptions, type Locale, type TranslateFn } from "@/shared/i18n/i18n";
import { personalizationText } from "@/shared/i18n/copy/personalizationCopy";
import { preferenceText } from "@/shared/i18n/copy/preferenceCopy";
import type { CommandPaletteItem } from "../components/palette/CommandPalette";

export interface BuildSettingsPaletteItemsOptions {
  locale: Locale;
  t: TranslateFn;
  paletteCopy: CommandPaletteCopy;
  preferences: AppPreferences;
  isNative: boolean;
  cfg: AppConfig | null | undefined;
  openSetting: (request: Omit<SettingsNavigationRequest, "revision">) => void;
}

export function buildSettingsPaletteItems({
  locale,
  t,
  paletteCopy,
  preferences,
  isNative,
  cfg,
  openSetting,
}: BuildSettingsPaletteItemsOptions): CommandPaletteItem[] {
  const prefCopy = preferenceText[locale];
  const persCopy = personalizationText[locale];
  const updCopy = updateText[locale];
  const hfCopy = hfTokenCopy[locale];
  const resetCopy = controlChoiceCopy[locale];
  const trayCopy = closeToTrayText[locale];
  const launchCopy = launchAtLoginText[locale];
  const apiLaunchCopy = startApiOnLaunchText[locale];

  const sectionTitle: Record<SettingsSection, string> = {
    general: t("settings.general"),
    appearance: t("settings.appearance"),
    chat: t("settings.chat"),
    personalization: persCopy.title,
    notifications: prefCopy.notifications,
    server: t("settings.server"),
    advanced: t("settings.advanced"),
  };

  const stateText = (value: boolean) => (value ? paletteCopy.stateOn : paletteCopy.stateOff);
  const sub = (section: SettingsSection, detail?: string) =>
    detail ? `${sectionTitle[section]} · ${detail}` : sectionTitle[section];
  const item = (
    id: string,
    section: SettingsSection,
    focusId: string,
    label: string,
    keywords: string,
    detail?: string,
  ): CommandPaletteItem => ({
    id: `setting:${id}`,
    label,
    group: "settings",
    subtitle: sub(section, detail),
    keywords,
    searchOnly: true,
    onSelect: () => openSetting({ section, focusId }),
  });

  const currentLanguage = localeOptions.find((entry) => entry.value === locale)?.label ?? locale;
  const currentDensity = preferences.appearance.density === "compact" ? t("settings.compact") : t("settings.comfortable");
  const currentTheme = preferences.theme === "light"
    ? t("theme.light")
    : preferences.theme === "dark"
      ? t("theme.dark")
      : t("theme.system");
  const currentFont = preferences.appearance.fontFamily === "system"
    ? prefCopy.fontSystem
    : preferences.appearance.fontFamily === "serif"
      ? prefCopy.fontSerif
      : prefCopy.fontDefault;
  const currentCodeFont = preferences.appearance.codeFontFamily === "system"
    ? prefCopy.codeFontSystem
    : prefCopy.codeFontDefault;
  const currentBusySubmit = preferences.chat.busySubmit === "steer"
    ? prefCopy.busySubmitSteer
    : prefCopy.busySubmitQueue;
  const currentLineSpacing = preferences.chat.lineSpacing === "compact"
    ? prefCopy.lineSpacingCompact
    : preferences.chat.lineSpacing === "relaxed"
      ? prefCopy.lineSpacingRelaxed
      : prefCopy.lineSpacingNormal;

  const items: CommandPaletteItem[] = [
    // General
    item(
      "language",
      "general",
      "settings-language",
      t("settings.language"),
      `${t("settings.languageDesc")} language locale 한국어 English 日本語 中文`,
      currentLanguage,
    ),
    item(
      "density",
      "general",
      "settings-density",
      t("settings.density"),
      `${t("settings.densityDesc")} density compact comfortable UI 밀도`,
      currentDensity,
    ),
    item(
      "updates",
      "general",
      "settings-check-update",
      updCopy.title,
      `${updCopy.description} ${updCopy.check} update release version 업데이트 버전`,
    ),

    // Appearance
    item(
      "theme",
      "appearance",
      "settings-theme",
      t("settings.theme"),
      `${t("settings.themeDesc")} theme dark light system appearance 다크 라이트 시스템`,
      currentTheme,
    ),
    item(
      "font-family",
      "appearance",
      "settings-font-family",
      prefCopy.appFont,
      `${prefCopy.appFontDesc} font typography sans serif 글꼴 폰트`,
      currentFont,
    ),
    item(
      "code-font",
      "appearance",
      "settings-code-font",
      prefCopy.codeFont,
      `${prefCopy.codeFontDesc} code monospace font 코드 고정폭 폰트`,
      currentCodeFont,
    ),
    item(
      "reduce-motion",
      "appearance",
      "settings-reduce-motion",
      t("settings.reduceMotion"),
      `${t("settings.reduceMotionDesc")} reduce motion animation transitions 애니메이션 모션 효과`,
      stateText(preferences.appearance.reduceMotion),
    ),

    // Chat
    item(
      "enter-to-send",
      "chat",
      "settings-enter-to-send",
      t("settings.enterToSend"),
      `${t("settings.enterToSendDesc")} enter send key submit 엔터 전송`,
      stateText(preferences.chat.enterToSend),
    ),
    item(
      "busy-submit",
      "chat",
      "settings-chat-busy-submit",
      prefCopy.busySubmit,
      `${prefCopy.busySubmitDesc} queue steer busy reply 대기열 중단`,
      currentBusySubmit,
    ),
    item(
      "stream",
      "chat",
      "settings-stream",
      t("settings.stream"),
      `${t("settings.streamDesc")} stream token response 스트리밍`,
      stateText(preferences.chat.streamResponses),
    ),
    item(
      "compact-messages",
      "chat",
      "settings-compact-messages",
      t("settings.compactMessages"),
      `${t("settings.compactMessagesDesc")} compact message bubble spacing 간결`,
      stateText(preferences.chat.compactMessages),
    ),
    item(
      "expand-reasoning",
      "chat",
      "settings-expand-reasoning",
      prefCopy.expandReasoning,
      `${prefCopy.expandReasoningDesc} reasoning thinking collapse expand 생각 추론 펼치기`,
      stateText(preferences.chat.expandReasoning),
    ),
    item(
      "line-spacing",
      "chat",
      "settings-chat-line-spacing",
      prefCopy.lineSpacing,
      `${prefCopy.lineSpacingDesc} line spacing height prose 줄 간격`,
      currentLineSpacing,
    ),

    // Personalization
    item(
      "personalization-apply",
      "personalization",
      "settings-personalization-apply",
      persCopy.application,
      `${persCopy.applicationDesc} ${persCopy.title} ${persCopy.searchTerms}`,
    ),

    // Notifications
    item(
      "notification-permission",
      "notifications",
      "settings-notification-permission",
      prefCopy.permission,
      `${prefCopy.permissionDesc} desktop alerts permission test 알림 권한 테스트`,
    ),
    item(
      "notify-chat",
      "notifications",
      "settings-notify-chat",
      prefCopy.chatCategory,
      `${prefCopy.chatCategoryDesc} ${prefCopy.notifications} notification chat reply`,
      stateText(preferences.notifications.chat),
    ),
    item(
      "notify-downloads",
      "notifications",
      "settings-notify-downloads",
      prefCopy.downloadsCategory,
      `${prefCopy.downloadsCategoryDesc} ${prefCopy.notifications} notification download runtime`,
      stateText(preferences.notifications.downloads),
    ),
    item(
      "notify-benchmark",
      "notifications",
      "settings-notify-benchmark",
      prefCopy.benchmarkCategory,
      `${prefCopy.benchmarkCategoryDesc} ${prefCopy.notifications} notification benchmark`,
      stateText(preferences.notifications.benchmark),
    ),

    // Server behavior
    item(
      "auto-start",
      "server",
      "settings-auto-start",
      t("settings.autoStart"),
      `${t("settings.autoStartDesc")} auto start model launch`,
      stateText(preferences.server.autoStart),
    ),

    // Advanced
    item(
      "confirm-destructive",
      "advanced",
      "settings-confirm-destructive",
      t("settings.confirmDestructive"),
      `${t("settings.confirmDestructiveDesc")} confirm delete destructive`,
      stateText(preferences.advanced.confirmDestructiveActions),
    ),
    item(
      "backup",
      "advanced",
      "settings-backup-export",
      t("settings.backupTitle"),
      `${t("settings.backupDescription")} ${t("settings.export")} ${t("settings.import")} backup json export import 백업 내보내기 가져오기`,
    ),
    item(
      "reset-preferences",
      "advanced",
      "settings-reset-action",
      t("settings.resetAction"),
      `${resetCopy.resetHint} reset default preferences 초기화`,
    ),
    item(
      "wipe-data",
      "advanced",
      "settings-wipe-action",
      t("ui.wipeDataTitle"),
      `${t("ui.wipeDataDescription")} wipe delete conversation data 대화 삭제 초기화`,
    ),
  ];

  if (isNative) {
    items.push(
      item(
        "personalization-editor",
        "personalization",
        "settings-personalization-text",
        `${persCopy.title} · AGENTS.md`,
        `${persCopy.editor} ${persCopy.source} ${persCopy.searchTerms}`,
      ),
      item(
        "launch-at-login",
        "server",
        "settings-launch-at-login",
        launchCopy.label,
        `${launchCopy.description} startup boot login 시작 프로그램`,
      ),
      item(
        "hf-token",
        "advanced",
        "settings-hf-token",
        hfCopy.title,
        `${hfCopy.hint} ${hfCopy.label} huggingface hugging face token gated 토큰`,
      ),
    );
    if (cfg) {
      items.push(
        item(
          "start-api-on-launch",
          "server",
          "settings-start-api-on-launch",
          apiLaunchCopy.label,
          `${apiLaunchCopy.description} api server launch autostart`,
          stateText(cfg.start_api_on_launch === true),
        ),
        item(
          "close-to-tray",
          "server",
          "settings-close-to-tray",
          trayCopy.label,
          `${trayCopy.description} system tray hide close minimize 시스템 트레이`,
          stateText(cfg.close_to_tray !== false),
        ),
      );
    }
  }

  return items;
}
