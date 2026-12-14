import { useSyncExternalStore } from "react";
import { getRuntimePendingSnapshot, subscribeRuntimePending, type RuntimePendingSnapshot } from "../lib/runtimePendingStore";

export function useRuntimePendingStore(): RuntimePendingSnapshot {
  return useSyncExternalStore(subscribeRuntimePending, getRuntimePendingSnapshot, getRuntimePendingSnapshot);
}
