import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { defaultPreferences, loadPreferences, resetPreferences, savePreferences, validatePreferences, type AppPreferences } from "./preferences";
import { storedLocale } from '../i18n/i18nCatalog';

describe("preferences persistence", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  it('starts in English on a clean installation regardless of the OS language', () => {
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('ko-KR');
    expect(defaultPreferences().locale).toBe('en');
    expect(loadPreferences().locale).toBe('en');
    expect(storedLocale()).toBe('en');
  });

  it('preserves the saved language on upgrade and falls back to English for damaged preferences', () => {
    localStorage.setItem('aiolm-locale', 'ja');
    expect(loadPreferences().locale).toBe('ja');
    expect(storedLocale()).toBe('ja');
    localStorage.clear();
    localStorage.setItem('aiolm-preferences', '{broken');
    expect(loadPreferences().locale).toBe('en');
    expect(storedLocale()).toBe('en');
  });

  it('prefers saved aiolm-preferences locale over stale legacy aiolm-locale', () => {
    localStorage.setItem('aiolm-locale', 'ja');
    savePreferences({ ...defaultPreferences(), locale: 'ko' });
    expect(storedLocale()).toBe('ko');
  });

  it('reports unavailable storage when completing initial setup', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage unavailable'); });
    expect(() => savePreferences(defaultPreferences(), { required: true })).toThrow('storage unavailable');
    expect(() => savePreferences(defaultPreferences())).not.toThrow();
  });

  it('uses the former system locale only when requested for an existing installation', () => {
    expect(loadPreferences('ko').locale).toBe('ko');
    savePreferences({ ...defaultPreferences(), locale: 'ja' });
    expect(loadPreferences('ko').locale).toBe('ja');
  });

  it("round-trips validated preferences through versioned storage", () => {
    const values = { ...defaultPreferences(), locale: "ko" as const, theme: "dark" as const };
    savePreferences(values);
    expect(loadPreferences()).toMatchObject({ locale: "ko", theme: "dark" });
  });
});

describe("personalization instruction source preferences", () => {
  beforeEach(() => localStorage.clear());

  it("disables both instruction sources and automatic skills for clean installs and existing version 1 settings", () => {
    expect(defaultPreferences().personalization).toEqual({ instructionSources: { agents: false, aiolm: false }, autoSkills: false });
    expect(loadPreferences().personalization).toEqual({ instructionSources: { agents: false, aiolm: false }, autoSkills: false });

    localStorage.setItem("aiolm-preferences", JSON.stringify({ version: 1, values: {
      locale: "ja", theme: "dark",
      chat: { enterToSend: false, lineSpacing: "relaxed" },
    } }));
    expect(loadPreferences()).toMatchObject({
      locale: "ja", theme: "dark",
      chat: { enterToSend: false, lineSpacing: "relaxed" },
      personalization: { instructionSources: { agents: false, aiolm: false }, autoSkills: false },
    });
  });

  it.each([
    { agents: true, aiolm: true },
    { agents: true, aiolm: false },
    { agents: false, aiolm: true },
    { agents: false, aiolm: false },
  ])("preserves agents=$agents and aiolm=$aiolm through storage roundtrips", (instructionSources) => {
    const values: AppPreferences = { ...defaultPreferences(), personalization: { instructionSources, autoSkills: !instructionSources.agents } };
    savePreferences(values);
    expect(loadPreferences()).toEqual(values);
    expect(JSON.parse(localStorage.getItem("aiolm-preferences")!)).toHaveProperty("version", 1);
  });

  it("restores default personalization choices when resetting preferences", () => {
    savePreferences({ ...defaultPreferences(), personalization: { instructionSources: { agents: true, aiolm: true }, autoSkills: true } });
    expect(resetPreferences().personalization).toEqual({ instructionSources: { agents: false, aiolm: false }, autoSkills: false });
    expect(loadPreferences().personalization).toEqual({ instructionSources: { agents: false, aiolm: false }, autoSkills: false });
  });

  it.each([
    { name: "absent group", personalization: undefined, expected: { agents: false, aiolm: false } },
    { name: "null group", personalization: null, expected: { agents: false, aiolm: false } },
    { name: "string group", personalization: "enabled", expected: { agents: false, aiolm: false } },
    { name: "missing sources", personalization: {}, expected: { agents: false, aiolm: false } },
    { name: "null sources", personalization: { instructionSources: null }, expected: { agents: false, aiolm: false } },
    { name: "boolean sources", personalization: { instructionSources: true }, expected: { agents: false, aiolm: false } },
    { name: "missing aiolm", personalization: { instructionSources: { agents: true } }, expected: { agents: true, aiolm: false } },
    { name: "missing agents", personalization: { instructionSources: { aiolm: true } }, expected: { agents: false, aiolm: true } },
    { name: "string agents", personalization: { instructionSources: { agents: "true", aiolm: true } }, expected: { agents: false, aiolm: true } },
    { name: "string aiolm", personalization: { instructionSources: { agents: true, aiolm: "true" } }, expected: { agents: true, aiolm: false } },
    { name: "numeric agents", personalization: { instructionSources: { agents: 1, aiolm: true } }, expected: { agents: false, aiolm: true } },
    { name: "numeric aiolm", personalization: { instructionSources: { agents: true, aiolm: 1 } }, expected: { agents: true, aiolm: false } },
    { name: "null fields", personalization: { instructionSources: { agents: null, aiolm: null } }, expected: { agents: false, aiolm: false } },
    { name: "object fields", personalization: { instructionSources: { agents: {}, aiolm: [] } }, expected: { agents: false, aiolm: false } },
  ])("defaults malformed $name to off without replacing valid true selections", ({ personalization, expected }) => {
    const values = { personalization } as unknown as AppPreferences;
    expect(validatePreferences(values).personalization).toEqual({ instructionSources: expected, autoSkills: false });

    localStorage.setItem("aiolm-preferences", JSON.stringify({ version: 1, values }));
    expect(loadPreferences().personalization).toEqual({ instructionSources: expected, autoSkills: false });
  });

  it("defaults malformed autoSkills to false while preserving explicit true", () => {
    for (const autoSkills of ["true", 1, null, {}]) {
      const values = { personalization: { autoSkills } } as unknown as AppPreferences;
      expect(validatePreferences(values).personalization.autoSkills).toBe(false);
    }
    const enabled = { ...defaultPreferences(), personalization: { instructionSources: { agents: true, aiolm: true }, autoSkills: true } };
    expect(validatePreferences(enabled).personalization.autoSkills).toBe(true);
    savePreferences(enabled);
    expect(loadPreferences().personalization.autoSkills).toBe(true);
  });

  it("stores only booleans, not instruction paths or contents", () => {
    const values = {
      ...defaultPreferences(),
      personalization: {
        instructionSources: { agents: false, aiolm: true, path: "/example/AGENTS.md", contents: "private instruction body" },
        path: "/example/AGENTS.md",
        contents: "private instruction body",
      },
    } as unknown as AppPreferences;
    const expected = { instructionSources: { agents: false, aiolm: true }, autoSkills: false };
    savePreferences(values);
    expect(JSON.parse(localStorage.getItem("aiolm-preferences")!)).toHaveProperty("values.personalization", expected);
  });
});

describe("typography and notification preferences", () => {
  beforeEach(() => localStorage.clear());

  it("starts with the shipped typography, a 100-round tool pause and every notification category on", () => {
    expect(loadPreferences()).toMatchObject({
      chat: { lineSpacing: "normal", autoTitle: true, toolRoundLimit: 100 },
      appearance: { fontFamily: "default" },
      notifications: { chat: true, downloads: true, benchmark: true },
    });
  });

  it("upgrades version 1 preferences saved before these settings existed", () => {
    localStorage.setItem("aiolm-preferences", JSON.stringify({ version: 1, values: {
      locale: "ja", theme: "dark",
      chat: { enterToSend: false },
      appearance: { reduceMotion: true, density: "compact" },
    } }));
    expect(loadPreferences()).toMatchObject({
      locale: "ja", theme: "dark",
      // Saved before the busy-submit choice existed: queueing never interrupts a reply.
      chat: { enterToSend: false, lineSpacing: "normal", busySubmit: "queue", expandReasoning: false, autoCompact: true, autoTitle: true, toolRoundLimit: 100 },
      appearance: { reduceMotion: true, density: "compact", fontFamily: "default" },
      notifications: { chat: true, downloads: true, benchmark: true },
    });
  });

  it("replaces unknown or mistyped values with defaults", () => {
    const d = defaultPreferences();
    const parsed = validatePreferences({
      ...d,
      chat: { ...d.chat, lineSpacing: "double", busySubmit: "interrupt", expandReasoning: "yes", autoCompact: "no", autoTitle: "no", toolRoundLimit: "25" },
      appearance: { ...d.appearance, fontFamily: "Comic Sans MS" },
      notifications: { chat: "false", downloads: 0, benchmark: false },
    } as unknown as AppPreferences);
    expect(parsed.chat.lineSpacing).toBe("normal");
    expect(parsed.chat.busySubmit).toBe("queue");
    expect(parsed.chat.expandReasoning).toBe(false);
    expect(parsed.chat.autoCompact).toBe(true);
    expect(parsed.chat.autoTitle).toBe(true);
    expect(parsed.chat.toolRoundLimit).toBe(100);
    expect(validatePreferences({ ...d, chat: { ...d.chat, toolRoundLimit: -1 as never } }).chat.toolRoundLimit).toBe(100);
    expect(validatePreferences({ ...d, chat: { ...d.chat, toolRoundLimit: 15 as never } }).chat.toolRoundLimit).toBe(100);
    expect(validatePreferences({ ...d, chat: { ...d.chat, toolRoundLimit: Number.NaN as never } }).chat.toolRoundLimit).toBe(100);
    expect(parsed.appearance).toMatchObject({ fontFamily: "default" });
    expect(parsed.notifications).toEqual({ chat: true, downloads: true, benchmark: false });
    expect(validatePreferences({ notifications: "all" } as unknown as AppPreferences).notifications).toEqual(d.notifications);
    expect(validatePreferences({ notifications: null } as unknown as AppPreferences).notifications).toEqual(d.notifications);
  });

  it("persists and resets the new settings", () => {
    const d = defaultPreferences();
    for (const toolRoundLimit of [25, 50, 0] as const) {
      const values: AppPreferences = {
        ...d,
        chat: { ...d.chat, lineSpacing: "relaxed", busySubmit: "steer", expandReasoning: true, autoCompact: false, autoTitle: false, toolRoundLimit },
        appearance: { ...d.appearance, fontFamily: "serif" },
        notifications: { chat: true, downloads: false, benchmark: true },
      };
      savePreferences(values);
      expect(loadPreferences()).toEqual(values);
    }
    expect(resetPreferences()).toEqual(d);
    expect(loadPreferences()).toEqual(d);
  });

  it("drops only retired preferences from older saves, keeping real choices and unrelated keys", () => {
    // Synthetic save written before the frontend unload hook, the developer
    // mode switch, the timestamp switch, the status polling interval, response
    // streaming, compact messages, the code font, and the destructive action
    // confirmation were retired. The extra* keys stand in for data saved by a
    // newer version that this one does not know about.
    localStorage.setItem("aiolm-preferences", JSON.stringify({ version: 1, values: {
      locale: "ko", theme: "dark",
      chat: { enterToSend: false, showTimestamps: true, streamResponses: false, compactMessages: true, extraChat: "kept" },
      server: { autoStart: true, autoStopOnExit: true, pollIntervalMs: 2000, extraServer: { nested: 1 } },
      appearance: { density: "compact", codeFontFamily: "system", extraAppearance: true },
      advanced: { developerMode: true, confirmDestructiveActions: false },
    } }));
    const kept = (values: unknown) => {
      expect(values).toMatchObject({
        chat: { enterToSend: false, extraChat: "kept" },
        server: { autoStart: true, extraServer: { nested: 1 } },
        appearance: { density: "compact", extraAppearance: true },
      });
      for (const path of ["chat.showTimestamps", "chat.streamResponses", "chat.compactMessages", "server.autoStopOnExit", "server.pollIntervalMs", "appearance.codeFontFamily", "advanced"]) {
        expect(values).not.toHaveProperty(path);
      }
    };

    kept(loadPreferences());
    savePreferences(loadPreferences());
    const stored: unknown = JSON.parse(localStorage.getItem("aiolm-preferences")!);
    expect(stored).toHaveProperty("values");
    if (!stored || typeof stored !== "object" || !("values" in stored)) throw new Error("Missing saved preference values.");
    kept(stored.values);
  });
});
