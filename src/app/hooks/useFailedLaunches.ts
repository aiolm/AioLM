import { useSyncExternalStore } from "react";
import { getTaskSnapshot, subscribeTasks } from "@/shared/state/taskRegistry";

/** Identifies the failed model loads still on screen; a new failure changes the value. */
const failedLaunches = () => getTaskSnapshot()
  .filter((task) => task.kind === "model-launch" && (task.state === "failed" || task.state === "crashed"))
  .map((task) => `${task.id}:${task.startedAt}`)
  .join(" ");

/** Re-renders only when that set changes, not on every progress update. */
export function useFailedLaunches(): string {
  return useSyncExternalStore(subscribeTasks, failedLaunches, failedLaunches);
}
