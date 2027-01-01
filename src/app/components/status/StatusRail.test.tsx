import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TelemetryContext, type Telemetry } from "@/features/dashboard/telemetryContext";
import { I18nProvider } from "@/shared/i18n/i18n";
import { buildSyntheticSnapshot } from "@/testing/dashboardTelemetry";
import { requestTotals } from "../../lib/statusSessions";
import StatusRail from "./StatusRail";

const mount = ({ attention = false, stale = false } = {}) => {
  const snapshot = buildSyntheticSnapshot();
  const onExpand = vi.fn();
  render(<I18nProvider initialLocale="en"><TelemetryContext value={{ snapshot, sessions: snapshot.sessions, stale, refreshNow: vi.fn() } as unknown as Telemetry}><StatusRail attention={attention} onExpand={onExpand} /></TelemetryContext></I18nProvider>);
  const count = (label: string) => screen.getByText(label).nextElementSibling!.textContent;
  return { onExpand, count, totals: requestTotals(snapshot.sessions) };
};

describe("folded status panel", () => {
  it("keeps the request counts beside the hardware figures and opens the panel", () => {
    const { onExpand, count, totals } = mount();
    for (const name of ["GPU", "VRAM", "CPU", "RAM"]) expect(screen.getByText(name)).toBeVisible();
    expect(count("Active")).toBe(String(totals.running));
    expect(count("Queued")).toBe(String(totals.queued));
    fireEvent.click(screen.getByRole("button", { name: "Open status panel" }));
    expect(onExpand).toHaveBeenCalledOnce();
  });

  it("says that the panel needs attention after a failed load", () => {
    mount({ attention: true });
    expect(screen.getByRole("button", { name: "Open status panel: needs attention" })).toBeVisible();
  });

  it("does not present old request counts as current", () => {
    const { count } = mount({ stale: true });
    expect(count("Active")).toBe("—");
    expect(count("Queued")).toBe("—");
  });
});
