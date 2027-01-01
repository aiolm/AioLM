import type { ReactNode } from "react";
import type { AppStore } from "@/shared/state/store";
import { useDashboardTelemetry } from "./hooks/useDashboardTelemetry";
import { TelemetryContext } from "./telemetryContext";

/** Runs the one telemetry stream; only components that read it render on a new frame. */
export default function TelemetryProvider({ store, active, children }: { store: AppStore; active: boolean; children: ReactNode }) {
  return <TelemetryContext value={useDashboardTelemetry({ active, store })}>{children}</TelemetryContext>;
}
