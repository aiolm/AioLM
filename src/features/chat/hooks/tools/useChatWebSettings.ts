import { useCallback, useEffect, useRef, useState } from "react";
import {
  chatWebAcknowledgeRemoved, chatWebClearKey, chatWebSetKey, chatWebSettings, chatWebUpdateSettings,
  type ChatWebProvider, type ChatWebSettings,
} from "@/shared/api/chatTools";

export interface ChatWebState {
  settings: ChatWebSettings | null;
  busy: boolean;
  error: string | null;
  clearError?: () => void;
  update: (patch: Partial<Pick<ChatWebSettings, "enabled" | "provider">>) => Promise<boolean>;
  /** Applies what the settings window collected in one go; resolves false when any part failed. */
  save: (draft: ChatWebDraft) => Promise<boolean>;
  clearKey: (provider: ChatWebProvider) => Promise<boolean>;
  /** Stops announcing that the saved search service is no longer offered. */
  acknowledgeRemoved?: () => Promise<boolean>;
}

export interface ChatWebDraft {
  provider: ChatWebProvider;
  /** A new key for `provider`, stored before the provider is switched to it. */
  key?: string;
}

/** Whether web access includes searching: a provider is chosen and its key is saved. */
export const chatWebCanSearch = (settings: ChatWebSettings) =>
  settings.provider !== null && settings.keys.includes(settings.provider);

/**
 * Web access settings, kept natively. They are read once the chat opens;
 * the browser build never asks.
 */
export function useChatWebSettings(enabled: boolean): ChatWebState {
  const [settings, setSettings] = useState<ChatWebSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);

  useEffect(() => {
    if (!enabled) return;
    let current = true;
    void chatWebSettings().then((next) => { if (current) setSettings(next); }, () => undefined);
    return () => { current = false; };
  }, [enabled]);

  const run = useCallback(async (action: () => Promise<ChatWebSettings>) => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      setSettings(await action());
      return true;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      return false;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, []);

  const clearError = useCallback(() => setError(null), []);

  return {
    settings, busy, error, clearError,
    update: (patch) => {
      if (!settings) return Promise.resolve(false);
      const next = { ...settings, ...patch };
      return run(() => chatWebUpdateSettings(next.enabled, next.provider));
    },
    save: ({ provider, key }) => {
      if (!settings) return Promise.resolve(false);
      return run(async () => {
        const trimmed = key?.trim();
        let activeSettings = settings;
        // Keep the stored key in view even if switching the provider fails after it.
        if (trimmed) {
          activeSettings = await chatWebSetKey(provider, trimmed);
          setSettings(activeSettings);
        }
        return chatWebUpdateSettings(activeSettings.enabled, provider);
      });
    },
    clearKey: (provider) => run(() => chatWebClearKey(provider)),
    acknowledgeRemoved: () => run(chatWebAcknowledgeRemoved),
  };
}
