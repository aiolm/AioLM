import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "./transport.ts";
import {
  dashboardSnapshot,
  telemetryClearEvents,
  telemetryClearTerminal,
  telemetryEvents,
  telemetryRecordInference,
  telemetryTerminalLines,
} from "./telemetry.ts";

vi.mock("./transport.ts", () => ({
  invoke: vi.fn(),
}));

describe("telemetry IPC api", () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
    vi.mocked(invoke).mockResolvedValue(undefined);
  });

  it("invokes dashboard_snapshot with refresh phase by default", async () => {
    await dashboardSnapshot();
    expect(invoke).toHaveBeenCalledWith("dashboard_snapshot", undefined, "refresh");
  });

  it("omits undefined sequence/limit options for telemetry_events and terminal lines", async () => {
    await telemetryEvents();
    expect(invoke).toHaveBeenLastCalledWith("telemetry_events", {}, "refresh");

    await telemetryEvents({ sinceSeq: 12, limit: 50 });
    expect(invoke).toHaveBeenLastCalledWith("telemetry_events", { sinceSeq: 12, limit: 50 }, "refresh");

    await telemetryTerminalLines("default");
    expect(invoke).toHaveBeenLastCalledWith("telemetry_terminal_lines", { sessionId: "default" }, "refresh");

    await telemetryTerminalLines("extra-1", { sinceSeq: 30, limit: 200 });
    expect(invoke).toHaveBeenLastCalledWith(
      "telemetry_terminal_lines",
      { sessionId: "extra-1", sinceSeq: 30, limit: 200 },
      "refresh",
    );
  });

  it("invokes clear and inference reporting commands with camelCase args", async () => {
    await telemetryClearEvents();
    expect(invoke).toHaveBeenLastCalledWith("telemetry_clear_events", undefined, "refresh");

    await telemetryClearTerminal("default");
    expect(invoke).toHaveBeenLastCalledWith("telemetry_clear_terminal", { sessionId: "default" }, "refresh");

    const report = {
      sessionId: "default",
      source: "chat" as const,
      phase: "complete" as const,
      promptTps: 410.5,
      decodeTps: 62.25,
      promptTokens: 120,
      decodeTokens: 48,
      ttftMs: 280,
    };
    await telemetryRecordInference(report);
    expect(invoke).toHaveBeenLastCalledWith("telemetry_record_inference", { report }, "refresh");
  });
});
