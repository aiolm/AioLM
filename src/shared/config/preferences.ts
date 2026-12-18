import type { ThemeMode } from "./theme";
import type { Locale } from "../i18n/i18nCatalog";

export type ChatLineSpacing = "compact" | "normal" | "relaxed";
export type AppFontFamily = "default" | "system" | "serif";
/**
 * How many tool rounds a single reply runs before pausing so the user can
 * continue with full context or ask the model to wrap up. `0` means unlimited
 * (still pauses on detected loops or context limits).
 */
export type ChatToolRoundLimit = 25 | 50 | 100 | 0;
export const CHAT_TOOL_ROUND_LIMITS: readonly ChatToolRoundLimit[] = [25, 50, 100, 0];
export const DEFAULT_CHAT_TOOL_ROUND_LIMIT: ChatToolRoundLimit = 100;
/**
 * What submitting a message does while a reply is still running or awaiting
 * MCP approval: wait in the queue, or stop that reply and send at once.
 */
export type ChatBusySubmit = "queue" | "steer";
/** Which finished tasks may raise an operating-system notification. */
export interface NotificationPreferences { chat: boolean; downloads: boolean; benchmark: boolean }

export interface AppPreferences {
  locale: Locale;
  theme: ThemeMode;
  /** `autoCompact`: summarize earlier messages when the conversation no longer fits the context window. `autoTitle`: ask the model for a short chat title after the first reply. */
  chat: { enterToSend: boolean; expandReasoning: boolean; lineSpacing: ChatLineSpacing; busySubmit: ChatBusySubmit; autoCompact: boolean; autoTitle: boolean; toolRoundLimit: ChatToolRoundLimit };
  server: { autoStart: boolean };
  /** `density` also sets the spacing of chat messages. */
  appearance: { reduceMotion: boolean; density: "comfortable" | "compact"; fontFamily: AppFontFamily };
  notifications: NotificationPreferences;
  /**
   * `autoSkills`: default for conversations (initially off). When enabled, the
   * chat lists the skill catalog for the model so it can read skills it needs;
   * off, only skills chosen with /skills apply. The chat + menu overrides it
   * per conversation.
   */
  personalization: { instructionSources: { agents: boolean; aiolm: boolean }; autoSkills: boolean };
}

interface StoredPreferences { version: 1; values: AppPreferences }
const KEY = "aiolm-preferences";

export const defaultPreferences = (): AppPreferences => ({
  locale: "en", theme: "system",
  // Queueing never interrupts a reply the user did not explicitly stop.
  chat: { enterToSend: true, expandReasoning: false, lineSpacing: "normal", busySubmit: "queue", autoCompact: true, autoTitle: true, toolRoundLimit: DEFAULT_CHAT_TOOL_ROUND_LIMIT },
  server: { autoStart: false },
  // "default" keeps the bundled typography the app shipped with.
  appearance: { reduceMotion: false, density: "comfortable", fontFamily: "default" },
  // Every category starts on; an alert still needs the system's permission.
  notifications: { chat: true, downloads: true, benchmark: true },
  // Personal instruction files apply only after the user selects them.
  personalization: { instructionSources: { agents: false, aiolm: false }, autoSkills: false },
});

const isLocale = (v: unknown): v is Locale => v === "ko" || v === "en" || v === "ja" || v === "zh";
const isTheme = (v: unknown): v is ThemeMode => v === "light" || v === "dark" || v === "system";
const oneOf = <T extends string>(values: readonly T[], v: unknown, fallback: T): T => values.includes(v as T) ? v as T : fallback;
const oneOfNumber = <T extends number>(values: readonly T[], v: unknown, fallback: T): T => typeof v === "number" && values.includes(v as T) ? v as T : fallback;
const strictBool = (v: unknown, fallback: boolean): boolean => typeof v === "boolean" ? v : fallback;
/**
 * Removes retired settings from a freshly built group copy. Other keys a
 * group carries, including ones this version does not know, stay untouched.
 */
const withoutRetired = <T extends object>(group: T, ...keys: string[]): T => {
  for (const key of keys) delete (group as Record<string, unknown>)[key];
  return group;
};

export function validatePreferences(input: Partial<AppPreferences> | null | undefined): AppPreferences {
  const d = defaultPreferences();
  const p = input ?? {};
  return {
    locale: isLocale(p.locale) ? p.locale : d.locale,
    theme: isTheme(p.theme) ? p.theme : d.theme,
    // Retired settings from older saves (timestamps, response streaming,
    // compact messages, the frontend unload hook, the status polling interval,
    // the code font) are dropped so they cannot ride along into state. The
    // advanced group held only retired switches (developer mode, destructive
    // action confirmation) and is no longer built at all.
    chat: withoutRetired({ ...d.chat, ...(p.chat ?? {}), enterToSend: Boolean(p.chat?.enterToSend ?? d.chat.enterToSend), expandReasoning: strictBool(p.chat?.expandReasoning, d.chat.expandReasoning), lineSpacing: oneOf(["compact", "normal", "relaxed"], p.chat?.lineSpacing, d.chat.lineSpacing), busySubmit: oneOf(["queue", "steer"], p.chat?.busySubmit, d.chat.busySubmit), autoCompact: strictBool(p.chat?.autoCompact, d.chat.autoCompact), autoTitle: strictBool(p.chat?.autoTitle, d.chat.autoTitle), toolRoundLimit: oneOfNumber(CHAT_TOOL_ROUND_LIMITS, p.chat?.toolRoundLimit, d.chat.toolRoundLimit) }, "showTimestamps", "streamResponses", "compactMessages"),
    server: withoutRetired({ ...d.server, ...(p.server ?? {}), autoStart: Boolean(p.server?.autoStart ?? d.server.autoStart) }, "autoStopOnExit", "pollIntervalMs"),
    appearance: withoutRetired({ ...d.appearance, ...(p.appearance ?? {}), reduceMotion: Boolean(p.appearance?.reduceMotion ?? d.appearance.reduceMotion), density: p.appearance?.density === "compact" ? "compact" : "comfortable", fontFamily: oneOf(["default", "system", "serif"], p.appearance?.fontFamily, d.appearance.fontFamily) }, "codeFontFamily"),
    // Built field by field: preferences saved before this group existed, or a
    // hand-edited save, can only enable a category with a real boolean.
    notifications: { chat: strictBool(p.notifications?.chat, d.notifications.chat), downloads: strictBool(p.notifications?.downloads, d.notifications.downloads), benchmark: strictBool(p.notifications?.benchmark, d.notifications.benchmark) },
    personalization: {
      instructionSources: {
        agents: strictBool(p.personalization?.instructionSources?.agents, d.personalization.instructionSources.agents),
        aiolm: strictBool(p.personalization?.instructionSources?.aiolm, d.personalization.instructionSources.aiolm),
      },
      autoSkills: strictBool(p.personalization?.autoSkills, d.personalization.autoSkills),
    },
  };
}

export function loadPreferences(fallbackLocale: Locale = 'en'): AppPreferences {
  const defaults = { ...defaultPreferences(), locale: fallbackLocale };
  if (typeof window === "undefined") return defaults;
  try {
    const raw = JSON.parse(window.localStorage.getItem(KEY) ?? "null") as StoredPreferences | null;
    if (raw?.version === 1) return validatePreferences({ ...raw.values, locale: isLocale(raw.values?.locale) ? raw.values.locale : fallbackLocale });
    const legacyTheme = window.localStorage.getItem("aiolm-theme");
    const legacyLocale = window.localStorage.getItem("aiolm-locale");
    return validatePreferences({
      theme: isTheme(legacyTheme) ? legacyTheme : "system",
      locale: isLocale(legacyLocale) ? legacyLocale : fallbackLocale,
    });
  } catch { return defaults; }
}

export function savePreferences(values: AppPreferences, options: { required?: boolean } = {}): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify({ version: 1, values: validatePreferences(values) } satisfies StoredPreferences));
  } catch (error) {
    // Initial setup must not be marked complete if its preferences were lost.
    if (options.required) throw error;
  }
}
export function resetPreferences(): AppPreferences { const next = defaultPreferences(); savePreferences(next); return next; }
