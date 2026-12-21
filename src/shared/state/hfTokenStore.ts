import { useSyncExternalStore } from "react";
import * as api from "../api/index.ts";

export interface HfTokenStatusSnapshot {
  configured: boolean;
}

let snapshot: HfTokenStatusSnapshot = { configured: false };
let generation = 0;
const listeners = new Set<() => void>();

function publish() {
  for (const listener of listeners) listener();
}

export function getHfTokenStatusSnapshot(): HfTokenStatusSnapshot {
  return snapshot;
}

export function subscribeHfTokenStatus(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Reads whether a local Hugging Face access token is configured across Discover and Settings. */
export function useHfTokenStatus(): HfTokenStatusSnapshot {
  return useSyncExternalStore(
    subscribeHfTokenStatus,
    getHfTokenStatusSnapshot,
    getHfTokenStatusSnapshot,
  );
}

function readApiMethod<K extends keyof typeof api>(key: K): (typeof api)[K] | undefined {
  try {
    return key in api ? api[key] : undefined;
  } catch {
    return undefined;
  }
}

export async function refreshHfTokenStatus(): Promise<void> {
  const isNative = readApiMethod("isNativeRuntimeAvailable");
  const fetchStatus = readApiMethod("hfTokenStatus");
  if (typeof isNative !== "function" || !isNative() || typeof fetchStatus !== "function") return;
  const own = ++generation;
  try {
    const status = await fetchStatus();
    if (own === generation && status.configured !== snapshot.configured) {
      snapshot = { configured: status.configured };
      publish();
    }
  } catch {
    // Keep the last known token status when transient or preview reads fail.
  }
}

export async function saveHfToken(token: string): Promise<api.HfTokenStatus> {
  const setToken = readApiMethod("hfSetToken");
  if (typeof setToken !== "function") {
    throw new Error("Hugging Face token management is unavailable.");
  }
  const own = ++generation;
  const status = await setToken(token);
  if (own === generation) {
    snapshot = { configured: status.configured };
    publish();
  }
  return status;
}

export async function clearHfToken(): Promise<api.HfTokenStatus> {
  const clearToken = readApiMethod("hfClearToken");
  if (typeof clearToken !== "function") {
    throw new Error("Hugging Face token management is unavailable.");
  }
  const own = ++generation;
  const status = await clearToken();
  if (own === generation) {
    snapshot = { configured: status.configured };
    publish();
  }
  return status;
}

/** Asks Hugging Face whether the saved token is accepted. Changes no stored state. */
export async function checkHfToken(): Promise<api.HfTokenCheck> {
  const checkToken = readApiMethod("hfCheckToken");
  if (typeof checkToken !== "function") {
    throw new Error("Hugging Face token management is unavailable.");
  }
  return checkToken();
}

export function resetHfTokenStoreForTests(): void {
  generation += 1;
  snapshot = { configured: false };
  publish();
}
