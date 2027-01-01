import { createContext, useContext } from "react";
import type { useDashboardTelemetry } from "./hooks/useDashboardTelemetry";

export type Telemetry = ReturnType<typeof useDashboardTelemetry>;

export const TelemetryContext = createContext<Telemetry | null>(null);

/** Live readings shared by the header, the status panel and the monitor page. */
export function useTelemetry(): Telemetry {
  const telemetry = useContext(TelemetryContext);
  if (!telemetry) throw new Error("useTelemetry needs a TelemetryProvider above it.");
  return telemetry;
}
