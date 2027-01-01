import { useState } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as desktop from "@/shared/api/desktop";
import * as api from "@/shared/api/index";
import type { DashboardSnapshot, ThroughputStats } from "@/shared/api/telemetry";
import { I18nProvider } from "@/shared/i18n/i18n";
import ActivityCenter from "@/app/components/centers/ActivityCenter";
import { PanelFeedbackOutlet, PanelFeedbackProvider } from "@/shared/components/feedback/PanelFeedback";
import { createTestStore } from "@/testing/appStore";
import { buildSyntheticSnapshot, frameFromSnapshot } from "@/testing/dashboardTelemetry";
import Dashboard from "./Dashboard";
import TelemetryProvider from "./TelemetryProvider";

const unmeasured: ThroughputStats = {
  livePpTps: null, liveTgTps: null, lastPpTps: null, lastTgTps: null, avgPpTps: null, avgTgTps: null,
  lastTtftMs: null, avgTtftMs: null, completedRequests: 0, totalPromptTokens: 0, totalDecodeTokens: 0,
};

function streamSnapshots(...snapshots: DashboardSnapshot[]) {
  let call = 0;
  vi.mocked(api.dashboardStream).mockImplementation(async (cursor) => {
    const snapshot = snapshots[Math.min(call, snapshots.length - 1)]!;
    call += 1;
    return frameFromSnapshot(snapshot, cursor);
  });
}

describe("monitor page", () => {
  beforeEach(() => {
    vi.spyOn(api, "isNativeRuntimeAvailable").mockReturnValue(true);
    vi.spyOn(api, "dashboardStream").mockImplementation(async (cursor) => frameFromSnapshot(buildSyntheticSnapshot(), cursor));
  });
  afterEach(() => { vi.restoreAllMocks(); });

  const load = { title: "Load a model", note: "Its speeds appear here", actions: <button type="button">Find models</button>, form: <form aria-label="Load form" /> };
  function Monitor() {
    const [expanded, setExpanded] = useState(false);
    return <Dashboard logsExpanded={expanded} onLogsExpandedChange={setExpanded} load={load} />;
  }
  const page = (active: boolean, store = createTestStore({ active_model: "Synthetic-Main.gguf" })) => (
    <I18nProvider initialLocale="en"><TelemetryProvider store={store} active={active}><Monitor /></TelemetryProvider></I18nProvider>
  );
  const mount = (active = true, store?: ReturnType<typeof createTestStore>) => render(page(active, store));
  const mountWithActivityCenter = () => render(
    <I18nProvider initialLocale="en">
      <PanelFeedbackProvider>
        <ActivityCenter hasActivity={false} attentionMessage="Something needs attention" globalError={false}><PanelFeedbackOutlet /></ActivityCenter>
        <TelemetryProvider store={createTestStore()} active><Monitor /></TelemetryProvider>
      </PanelFeedbackProvider>
    </I18nProvider>,
  );
  const speedRow = async (model: string) => (await within(screen.getByTestId("speed-section")).findByText(model)).closest("li")!;
  /** A model's three speeds as "value average", by name. */
  const speeds = (row: HTMLElement) => Object.fromEntries([...row.querySelectorAll("dl > div")].map((item) => [
    item.querySelector("dt")!.textContent, item.querySelector("dd")!.textContent.trim(),
  ]));

  it("lists each model's latest speeds beside its averages, without charting them", async () => {
    mount();
    expect(speeds(await speedRow("Synthetic-Main.gguf"))).toEqual({
      "Generation": "45.0 Avg 40.0", "Prompt processing": "1,200 Avg 1,000", "First token": "0.32 s Avg 0.30 s",
    });
    const coder = await speedRow("Synthetic-Coder.gguf");
    expect(speeds(coder)).toEqual({ "Generation": "27.4 Avg 20.0", "Prompt processing": "~642 Avg 500", "First token": "0.28 s Avg 0.26 s" });
    expect(within(coder).getByText("Prompt processing").parentElement).toHaveAttribute("title", "Estimated from uncached prompt tokens and time to first token");
    const section = screen.getByTestId("speed-section");
    expect(within(section).getByText("12 requests, 2k in, 512 out tokens")).toBeVisible();
    // Requests finish now and then, so a line over time would only join distant points.
    expect(section.querySelector(".resource-graph, polyline, [role='img']")).toBeNull();
  });

  it("keeps the last speeds while idle and leaves out averages that were never measured", async () => {
    const base = buildSyntheticSnapshot();
    const [main, coder] = base.modelThroughput!;
    streamSnapshots({
      ...base,
      modelThroughput: [
        { ...main!, throughput: { ...main!.throughput, livePpTps: null, liveTgTps: null, lastTtftMs: null } },
        { ...coder!, throughput: { ...coder!.throughput, avgPpTps: null, avgTgTps: null, avgTtftMs: null } },
      ],
    });
    mount();
    expect(speeds(await speedRow("Synthetic-Main.gguf"))).toEqual({ "Generation": "45.0 Avg 40.0", "Prompt processing": "1,200 Avg 1,000", "First token": "— Avg 0.30 s" });
    expect(speeds(await speedRow("Synthetic-Coder.gguf"))).toEqual({ "Generation": "27.4", "Prompt processing": "~642", "First token": "0.28 s" });
  });

  it("offers the load form under its own title while no model is loaded", async () => {
    const base = buildSyntheticSnapshot();
    streamSnapshots({ ...base, sessions: [], modelThroughput: [], throughputHistory: [], throughput: unmeasured });
    mount();
    const section = await screen.findByTestId("speed-section");
    expect(within(section).getByRole("heading", { level: 1, name: "Load a model" })).toBeVisible();
    expect(within(section).getByText("Its speeds appear here")).toBeVisible();
    expect(within(section).getByRole("form", { name: "Load form" })).toBeVisible();
    expect(within(section).getByRole("button", { name: "Find models" })).toBeVisible();
    // The log and the terminal stay below it.
    expect(screen.getByTestId("monitor")).toHaveTextContent("Event log");
    expect(within(section).queryByRole("button", { name: "Reset" })).not.toBeInTheDocument();
  });

  it("lists a loaded model before its first request and says what fills in its speeds", async () => {
    const base = buildSyntheticSnapshot();
    streamSnapshots({
      ...base, modelThroughput: [], throughputHistory: [], throughput: unmeasured,
      sessions: [{ ...base.sessions[0]!, activeRequests: 0, throughput: unmeasured }],
    });
    mount();
    expect(speeds(await speedRow("Synthetic-Main.gguf"))).toEqual({ "Generation": "—", "Prompt processing": "—", "First token": "—" });
    expect(screen.getByText(/^Send a request from Chat or the API\./)).toBeVisible();
  });

  it("resets the recorded speeds and totals", async () => {
    let reset = false;
    vi.spyOn(api, "telemetryResetThroughput").mockImplementation(async () => { reset = true; });
    vi.mocked(api.dashboardStream).mockImplementation(async (cursor) => {
      const base = buildSyntheticSnapshot();
      return frameFromSnapshot(reset ? {
        ...base, throughput: unmeasured, modelThroughput: [], throughputHistory: [],
        sessions: base.sessions.map((session) => ({ ...session, activeRequests: 0, throughput: unmeasured })),
      } : base, cursor);
    });
    mount();
    await speedRow("Synthetic-Main.gguf");
    fireEvent.click(await screen.findByRole("button", { name: "Reset" }));
    await waitFor(() => expect(api.telemetryResetThroughput).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.queryByText(/12 requests/)).not.toBeInTheDocument());
    expect(speeds(await speedRow("Synthetic-Main.gguf"))).toEqual({ "Generation": "—", "Prompt processing": "—", "First token": "—" });
    expect(screen.queryByRole("button", { name: "Reset" })).not.toBeInTheDocument();
  });

  it("reports a failed action in the activity center instead of on the page", async () => {
    vi.spyOn(api, "telemetryResetThroughput").mockRejectedValueOnce(new Error("Synthetic reset failure"));
    mountWithActivityCenter();
    fireEvent.click(await screen.findByRole("button", { name: "Reset" }));
    const popover = screen.getByTestId("activity-center-popover");
    await waitFor(() => expect(popover).not.toHaveAttribute("hidden"));
    expect(within(popover).getByRole("alert")).toHaveTextContent("Synthetic reset failure");
    expect(within(screen.getByTestId("monitor")).queryByText("Synthetic reset failure")).not.toBeInTheDocument();
    fireEvent.click(within(popover).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(popover).toHaveAttribute("hidden"));
  });

  it("shows terminal output per model and follows the chosen one", async () => {
    mount();
    const logs = within(screen.getByTestId("log-panel"));
    expect(await logs.findByText("Started Synthetic-Main.gguf")).toBeVisible();
    expect(logs.getByText(/API \/v1\/chat\/completions/)).toBeVisible();
    fireEvent.click(logs.getByRole("button", { name: "Terminal" }));
    const output = logs.getByRole("log", { name: "Terminal" });
    expect(await within(output).findByText("listening on 127.0.0.1:8081")).toBeVisible();
    expect(within(output).queryByText("Started Synthetic-Main.gguf")).not.toBeInTheDocument();

    fireEvent.click(logs.getByRole("combobox"));
    fireEvent.click(await screen.findByRole("option", { name: "Synthetic-Coder.gguf" }));
    expect(await within(output).findByText("coder worker ready on :8082")).toBeVisible();
    expect(vi.mocked(api.dashboardStream).mock.calls.at(-1)![0].terminalSessionId).toBe("extra-1");
  });

  it("never shows one model's output under another while the chosen one is loading", async () => {
    mount();
    const logs = within(screen.getByTestId("log-panel"));
    await logs.findByText("Started Synthetic-Main.gguf");
    fireEvent.click(logs.getByRole("button", { name: "Terminal" }));
    const output = logs.getByRole("log", { name: "Terminal" });
    await within(output).findByText("listening on 127.0.0.1:8081");

    let answer!: () => void;
    const held = new Promise<void>((resolve) => { answer = resolve; });
    vi.mocked(api.dashboardStream).mockImplementation(async (cursor) => { await held; return frameFromSnapshot(buildSyntheticSnapshot(), cursor); });
    fireEvent.click(logs.getByRole("combobox"));
    fireEvent.click(await screen.findByRole("option", { name: "Synthetic-Coder.gguf" }));
    expect(within(output).queryByText("listening on 127.0.0.1:8081")).not.toBeInTheDocument();
    expect(logs.getByRole("button", { name: "Clear terminal" })).toBeDisabled();
    await act(async () => { answer(); });
    expect(await within(output).findByText("coder worker ready on :8082")).toBeVisible();
  });

  it("tells sessions running the same model apart by their saved names", async () => {
    const base = buildSyntheticSnapshot();
    streamSnapshots({ ...base, sessions: [base.sessions[0]!, { ...base.sessions[1]!, id: "saved", name: "runtime-alias", model: "Synthetic-Main.gguf" }] });
    mount(true, createTestStore({ sessions: [{
      id: "saved", name: "Vision workspace", enabled: true,
      models: { primary_model: "models/Synthetic-Main.gguf", mmproj: "", draft_model: "" },
      gpu: { gpu_ids: [], main_gpu: null, split_mode: "none", tensor_split: [], draft_gpu_id: null },
    }] }));
    await screen.findByText("Started Synthetic-Main.gguf");
    fireEvent.click(screen.getByRole("button", { name: "Terminal" }));
    fireEvent.click(screen.getByRole("combobox"));
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual([
      "Synthetic-Main.gguf (Default)", "Synthetic-Main.gguf (Vision workspace)",
    ]);
  });

  it("filters events by level, copies what is shown and clears each log on its own", async () => {
    const base = buildSyntheticSnapshot();
    const event = (seq: number, level: "info" | "warn" | "error", message: string) => ({ ...base.events[0]!, seq, level, message });
    const events = [event(1, "info", "Loaded"), event(2, "warn", "Slow disk"), event(3, "error", "Out of memory"), event(4, "warn", "Retrying")];
    let eventsCleared = false;
    let terminalCleared = false;
    vi.spyOn(api, "telemetryClearEvents").mockImplementation(async () => { eventsCleared = true; });
    vi.spyOn(api, "telemetryClearTerminal").mockImplementation(async () => { terminalCleared = true; });
    vi.mocked(api.dashboardStream).mockImplementation(async (cursor) => {
      const frame = frameFromSnapshot({ ...base, events: eventsCleared ? [] : events }, cursor);
      return terminalCleared && frame.terminal ? { ...frame, terminal: { ...frame.terminal, lines: [], lastSeq: 0 } } : frame;
    });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    mount();
    const logs = within(screen.getByTestId("log-panel"));
    await logs.findByText("Loaded");
    fireEvent.click(logs.getByRole("button", { name: /Warnings.*2/ }));
    expect(logs.queryByText("Loaded")).not.toBeInTheDocument();
    expect(logs.getByText("Slow disk")).toBeVisible();
    fireEvent.click(logs.getByRole("button", { name: /Errors.*1/ }));
    expect(logs.getByText("Out of memory")).toBeVisible();
    expect(logs.queryByText("Slow disk")).not.toBeInTheDocument();

    fireEvent.click(logs.getByRole("button", { name: "Copy event log" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    expect(writeText.mock.calls[0]![0]).toMatch(/\terror\tsession\tOut of memory$/);

    fireEvent.click(logs.getByRole("button", { name: "Clear event log" }));
    expect(await logs.findByText("No events recorded yet.")).toBeVisible();
    expect(api.telemetryClearTerminal).not.toHaveBeenCalled();
    fireEvent.click(logs.getByRole("button", { name: "Terminal" }));
    expect(await logs.findByText("listening on 127.0.0.1:8081")).toBeVisible();
    fireEvent.click(logs.getByRole("button", { name: "Clear terminal" }));
    await waitFor(() => expect(api.telemetryClearTerminal).toHaveBeenCalledExactlyOnceWith("default"));
    await waitFor(() => expect(logs.queryByText("listening on 127.0.0.1:8081")).not.toBeInTheDocument());
    expect(logs.getByRole("button", { name: "Clear terminal" })).toBeDisabled();
  });

  it("gives the whole page to the log and brings the speeds back", async () => {
    mount();
    await speedRow("Synthetic-Main.gguf");
    fireEvent.click(screen.getByRole("button", { name: "Expand logs" }));
    expect(screen.queryByTestId("speed-section")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Logs");
    expect(screen.getByText("Started Synthetic-Main.gguf")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Show speeds" }));
    expect(await speedRow("Synthetic-Main.gguf")).toBeVisible();
  });

  it("stops polling while it is not active", async () => {
    const view = mount();
    await screen.findByText("Started Synthetic-Main.gguf");
    vi.useFakeTimers();
    try {
      view.rerender(page(false));
      const calls = vi.mocked(api.dashboardStream).mock.calls.length;
      await act(async () => { vi.advanceTimersByTime(3500); });
      expect(vi.mocked(api.dashboardStream).mock.calls.length).toBe(calls);
    } finally {
      vi.useRealTimers();
    }
  });

  it("pauses the stream while the window is minimized and refreshes as soon as it is restored", async () => {
    let reportMinimized: ((minimized: boolean) => void) | undefined;
    vi.spyOn(desktop, "watchWindowMinimized").mockImplementation(async (onChange) => {
      reportMinimized = onChange;
      onChange(false);
      return () => undefined;
    });

    mount();
    await screen.findByText("Started Synthetic-Main.gguf");
    await waitFor(() => expect(reportMinimized).toBeDefined());

    vi.useFakeTimers();
    try {
      act(() => reportMinimized!(true));
      const countWhileMinimized = vi.mocked(api.dashboardStream).mock.calls.length;
      await act(async () => {
        vi.advanceTimersByTime(3500);
      });
      expect(vi.mocked(api.dashboardStream).mock.calls.length).toBe(countWhileMinimized);

      await act(async () => {
        reportMinimized!(false);
      });
      expect(vi.mocked(api.dashboardStream).mock.calls.length).toBe(countWhileMinimized + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("requests only new data after the first frame by sending the received cursors", async () => {
    mount();
    await screen.findByText("Started Synthetic-Main.gguf");

    await waitFor(() => expect(vi.mocked(api.dashboardStream).mock.calls.length).toBeGreaterThanOrEqual(2), {
      timeout: 2500,
    });
    const [firstCursor] = vi.mocked(api.dashboardStream).mock.calls[0]!;
    expect(firstCursor.events).toBeUndefined();
    expect(firstCursor.terminalSessionId).toBe("default");
    const [nextCursor] = vi.mocked(api.dashboardStream).mock.calls.at(-1)!;
    expect(nextCursor.events).toEqual({ epoch: 1, seq: 2 });
    expect(nextCursor.resources).toEqual({ epoch: 1, seq: 4 });
    expect(nextCursor.terminal).toEqual({ epoch: 1, seq: 2 });
  });

  it("routes telemetry poll warnings to ActivityCenter, keeps dismissal across identical poll failures, and resurfaces on new or post-recovery failures", async () => {
    vi.useFakeTimers();
    try {
      const base = buildSyntheticSnapshot();
      vi.mocked(api.dashboardStream)
        .mockRejectedValueOnce(new Error("Telemetry IPC failed"))
        .mockRejectedValueOnce(new Error("Telemetry IPC failed"))
        .mockRejectedValueOnce(new Error("Telemetry IPC timed out"))
        .mockImplementationOnce(async (cursor) => frameFromSnapshot(base, cursor))
        .mockRejectedValueOnce(new Error("Telemetry IPC failed"));

      mountWithActivityCenter();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      const workspace = screen.getByTestId("monitor");
      const popover = screen.getByTestId("activity-center-popover");
            expect(within(workspace).queryByText("Unable to refresh the monitor")).not.toBeInTheDocument();
      expect(popover).not.toHaveAttribute("hidden");
      expect(within(popover).getByRole("status")).toHaveTextContent("Unable to refresh the monitor");
      expect(within(popover).getByRole("status")).toHaveTextContent("Telemetry IPC failed");

      fireEvent.click(within(popover).getByRole("button", { name: "Dismiss" }));
      expect(within(popover).queryByRole("status")).not.toBeInTheDocument();
      expect(popover).toHaveAttribute("hidden");

      // Identical consecutive poll failure stays dismissed
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(within(popover).queryByRole("status")).not.toBeInTheDocument();
      expect(popover).toHaveAttribute("hidden");

      // A different poll error resurfaces in ActivityCenter
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(popover).not.toHaveAttribute("hidden");
      expect(within(popover).getByRole("status")).toHaveTextContent("Telemetry IPC timed out");

      // A healthy poll clears the error, so a later failure announces again
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(within(popover).queryByRole("status")).not.toBeInTheDocument();
      expect(popover).toHaveAttribute("hidden");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(popover).not.toHaveAttribute("hidden");
      expect(within(popover).getByRole("status")).toHaveTextContent("Telemetry IPC failed");
    } finally {
      vi.useRealTimers();
    }
  });
});
