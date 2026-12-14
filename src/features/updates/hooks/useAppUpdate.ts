import { useSyncExternalStore } from "react";
import { appUpdater } from "../lib/appUpdater";

export function useAppUpdate(updater = appUpdater) {
  return useSyncExternalStore(updater.subscribe, updater.getSnapshot, updater.getSnapshot);
}
