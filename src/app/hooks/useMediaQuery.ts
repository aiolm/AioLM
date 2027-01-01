import { useCallback, useSyncExternalStore } from "react";

/** Follows a media query; `fallback` answers where the browser has no matchMedia. */
export function useMediaQuery(query: string, fallback: boolean): boolean {
  const subscribe = useCallback((onChange: () => void) => {
    if (typeof window.matchMedia !== "function") return () => undefined;
    const media = window.matchMedia(query);
    media.addEventListener?.("change", onChange);
    return () => media.removeEventListener?.("change", onChange);
  }, [query]);
  return useSyncExternalStore(subscribe, () => (typeof window.matchMedia === "function" ? window.matchMedia(query).matches : fallback));
}
