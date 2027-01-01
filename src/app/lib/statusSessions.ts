import type { SessionTelemetry } from "@/shared/api/telemetry";
import type { AppTask } from "@/shared/state/taskRegistry";
import type { HeaderSession } from "../hooks/useHeaderSessions";

/** One row of the status panel: a session, the load working on it, or both. */
export interface StatusSession {
  id: string;
  session?: HeaderSession;
  telemetry?: SessionTelemetry;
  /** The latest load of this session, kept until it is dismissed or replaced. */
  launch?: AppTask;
}

/** Requests every session is answering and holding back, as one pair of counts. */
export function requestTotals(readings: readonly SessionTelemetry[]): { running: number; queued: number } {
  let running = 0;
  let queued = 0;
  for (const session of readings) {
    running += session.queue?.running ?? session.activeRequests;
    queued += session.queue?.queued ?? 0;
  }
  return { running, queued };
}

export const isActiveLaunch = (task: AppTask | undefined) => task?.state === "running" || task?.state === "cancelling";
export const isFailedLaunch = (task: AppTask | undefined) => task?.state === "failed" || task?.state === "crashed";

/**
 * Joins live and failed sessions, their telemetry and model loads into one list,
 * so a load never appears beside the session it is starting.
 */
export function buildStatusSessions(
  attention: readonly HeaderSession[],
  all: readonly HeaderSession[],
  telemetry: readonly SessionTelemetry[],
  tasks: readonly AppTask[],
): StatusSession[] {
  const readings = new Map(telemetry.map((session) => [session.id, session]));
  const launches = new Map<string, AppTask>();
  for (const task of tasks) {
    if (task.kind !== "model-launch" || task.state === "completed") continue;
    const id = task.targetId ?? task.id;
    const known = launches.get(id);
    if (!known || (isActiveLaunch(task) && !isActiveLaunch(known))) launches.set(id, task);
  }
  const rows: StatusSession[] = attention.map((session) => {
    const launch = launches.get(session.id);
    launches.delete(session.id);
    return { id: session.id, session, telemetry: readings.get(session.id), launch };
  });
  for (const [id, launch] of launches) {
    rows.push({ id, session: all.find((session) => session.id === id), telemetry: readings.get(id), launch });
  }
  return rows;
}
