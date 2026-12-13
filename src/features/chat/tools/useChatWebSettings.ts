import { useCallback, useEffect, useState } from "react";
import {
  chatWebClearKey, chatWebSetKey, chatWebSettings, chatWebUpdateSettings,
  type ChatWebProvider, type ChatWebSettings,
} from "../../../shared/api/chatTools";

export interface ChatWebState {
  settings: ChatWebSettings | null;
  busy: boolean;
  error: string | null;
  update: (patch: Partial<Pick<ChatWebSettings, "enabled" | "provider" | "searxngUrl">>) => Promise<void>;
  setKey: (provider: ChatWebProvider, key: string) => Promise<void>;
  clearKey: (provider: ChatWebProvider) => Promise<void>;
}

/**
 * Web search settings, kept natively. They are read once the chat opens;
 * the browser build never asks.
 */
export function useChatWebSettings(enabled: boolean): ChatWebState {
  const [settings, setSettings] = useState<ChatWebSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let current = true;
    void chatWebSettings().then((next) => { if (current) setSettings(next); }, () => undefined);
    return () => { current = false; };
  }, [enabled]);

  const run = useCallback(async (action: () => Promise<ChatWebSettings>) => {
    setBusy(true);
    setError(null);
    try {
      setSettings(await action());
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }, []);

  return {
    settings, busy, error,
    update: (patch) => {
      if (!settings) return Promise.resolve();
      const next = { ...settings, ...patch };
      return run(() => chatWebUpdateSettings(next.enabled, next.provider, next.searxngUrl));
    },
    setKey: (provider, key) => run(() => chatWebSetKey(provider, key)),
    clearKey: (provider) => run(() => chatWebClearKey(provider)),
  };
}
