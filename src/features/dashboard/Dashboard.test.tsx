import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as desktop from "../../shared/api/desktop";
import * as api from "../../shared/api/index";
import type {
  DashboardSnapshot,
  DashboardStreamCursor,
  DashboardStreamFrame,
  TerminalLine,
} from "../../shared/api/telemetry";
import { I18nProvider } from "../../shared/i18n/i18n";
import ActivityCenter from "../../shared/ui/centers/ActivityCenter";
import { PanelFeedbackOutlet, PanelFeedbackProvider } from "../../shared/ui/PanelFeedback";
import { createTestStore } from "../../testing/appStore";
import Dashboard from "./Dashboard";

const GIB = 1024 ** 3;

function buildHistoryPoints(count: number, gpuNull = false) {
  return Array.from({ length: count }, (_, idx) => ({
    timestampMs: 1_699_999_990_000 + idx * 1000,
    cpuPercent: 18 + idx * 2,
    ramUsedBytes: (22 + idx) * GIB,
    ramTotalBytes: 64 * GIB,
    vramUsedBytes: gpuNull ? null : (10 + idx) * GIB,
    vramTotalBytes: 24 * GIB,
    gpuUtilizationPercent: gpuNull ? null : 45 + idx * 5,
    gpuTemperatureC: gpuNull ? null : 58 + idx,
    gpuPowerWatts: gpuNull ? null : 180 + idx * 10,
  }));
}

function buildSyntheticSnapshot(): DashboardSnapshot {
  return {
    timestampMs: 1_700_000_000_000,
    api: {
      running: true,
      url: "http://127.0.0.1:8080/v1",
      port: 8080,
    },
    system: {
      cpuPercent: 24,
      cpuName: "Synthetic CPU",
      logicalCores: 16,
      physicalCores: 8,
      ramUsedBytes: 24 * GIB,
      ramTotalBytes: 64 * GIB,
      ramPercent: 37.5,
      gpus: [
        {
          index: 0,
          name: "Synthetic GPU 24G",
          vendor: "amd",
          vramUsedBytes: 12 * GIB,
          vramTotalBytes: 24 * GIB,
          utilizationPercent: 64,
          temperatureC: 62,
          powerWatts: 210,
          powerLimitWatts: 350,
        },
      ],
      history: buildHistoryPoints(4, false),
    },
    throughput: {
      livePpTps: 1842,
      liveTgTps: 72.4,
      lastPpTps: 1842,
      lastTgTps: 72.4,
      avgPpTps: 1500,
      avgTgTps: 60.0,
      completedRequests: 12,
      totalPromptTokens: 2048,
      totalDecodeTokens: 512,
    },
    throughputHistory: [
      { timestampMs: 1_699_999_995_000, sessionId: "default", source: "chat", phase: "complete", ppTps: 1200, tgTps: 45 },
      { timestampMs: 1_700_000_000_000, sessionId: "extra-1", source: "api", phase: "complete", ppTps: 1842, tgTps: 72.4 },
    ],
    sessions: [
      {
        id: "default",
        name: "Default",
        state: "running",
        provider: "llama.cpp",
        runtimeId: "vulkan",
        model: "Synthetic-Main.gguf",
        url: "http://127.0.0.1:8081/v1",
        pid: 4100,
        activeRequests: 1,
        uptimeSeconds: 3665,
        idleSeconds: 0,
        rssBytes: 4 * GIB,
        throughput: {
          livePpTps: 1200,
          liveTgTps: 45,
          lastPpTps: 1200,
          lastTgTps: 45,
          avgPpTps: 1000,
          avgTgTps: 40,
          completedRequests: 8,
          totalPromptTokens: 1024,
          totalDecodeTokens: 256,
        },
        error: null,
      },
      {
        id: "extra-1",
        name: "Coder Worker",
        state: "running",
        provider: "vllm",
        runtimeId: "cuda",
        model: "Synthetic-Coder.gguf",
        url: "http://127.0.0.1:8082/v1",
        pid: 5200,
        activeRequests: 0,
        uptimeSeconds: 95,
        idleSeconds: 12,
        rssBytes: 2 * GIB,
        throughput: {
          livePpTps: 642,
          liveTgTps: 27.4,
          lastPpTps: 642,
          lastTgTps: 27.4,
          avgPpTps: 500,
          avgTgTps: 20,
          completedRequests: 4,
          totalPromptTokens: 1024,
          totalDecodeTokens: 256,
        },
        error: null,
      },
    ],
    events: [
      {
        seq: 1,
        timestampMs: 1_699_999_995_000,
        level: "info",
        category: "session",
        sessionId: "default",
        message: "Started Synthetic-Main.gguf",
      },
      {
        seq: 2,
        timestampMs: 1_700_000_000_000,
        level: "info",
        category: "api",
        sessionId: "extra-1",
        message: "API /v1/chat/completions · Synthetic-Coder.gguf",
      },
    ],
  };
}

const terminalLinesBySession: Record<string, TerminalLine[]> = {
  default: [
    { seq: 1, timestampMs: 1_699_999_995_000, stream: "stderr", text: "ggml_vulkan: initialized" },
    { seq: 2, timestampMs: 1_699_999_996_000, stream: "stdout", text: "listening on 127.0.0.1:8081" },
  ],
  "extra-1": [
    { seq: 1, timestampMs: 1_700_000_000_000, stream: "stdout", text: "coder worker ready on :8082" },
  ],
};

/** A full-resync stream frame carrying the snapshot's state and the followed session's terminal. */
function frameFromSnapshot(
  snapshot: DashboardSnapshot,
  cursor: DashboardStreamCursor,
): DashboardStreamFrame {
  const { history, ...system } = snapshot.system;
  const sessionId = cursor.terminalSessionId;
  const lines = sessionId ? terminalLinesBySession[sessionId] ?? [] : [];
  return {
    timestampMs: snapshot.timestampMs,
    api: snapshot.api,
    system,
    resourceHistory: { epoch: 1, lastSeq: history.length, reset: true, points: history },
    throughput: snapshot.throughput,
    throughputHistory: {
      epoch: 1,
      lastSeq: snapshot.throughputHistory.length,
      reset: true,
      points: snapshot.throughputHistory,
    },
    sessions: snapshot.sessions,
    events: { epoch: 1, lastSeq: snapshot.events.length, reset: true, entries: snapshot.events },
    terminal: sessionId
      ? { sessionId, epoch: 1, lastSeq: lines.length, reset: true, lines, pending: [] }
      : null,
  };
}

function streamSnapshots(...snapshots: DashboardSnapshot[]) {
  let call = 0;
  vi.mocked(api.dashboardStream).mockImplementation(async (cursor) => {
    const snapshot = snapshots[Math.min(call, snapshots.length - 1)]!;
    call += 1;
    return frameFromSnapshot(snapshot, cursor);
  });
}

describe("Dashboard panel", () => {
  beforeEach(() => {
    vi.spyOn(api, "isNativeRuntimeAvailable").mockReturnValue(true);
    vi.spyOn(api, "dashboardStream").mockImplementation(async (cursor) =>
      frameFromSnapshot(buildSyntheticSnapshot(), cursor),
    );
    vi.spyOn(api, "telemetryClearEvents").mockResolvedValue(undefined);
    vi.spyOn(api, "telemetryClearTerminal").mockResolvedValue(undefined);
    vi.spyOn(api, "sessionStop").mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function renderDashboard(active = true) {
    const store = createTestStore({ active_model: "Synthetic-Main.gguf" });
    const onOpenModels = vi.fn();
    const onOpenDefaultSettings = vi.fn();
    const onOpenSessionSettings = vi.fn();
    const onNavigate = vi.fn();

    const utils = render(
      <I18nProvider initialLocale="en">
        <Dashboard
          store={store}
          active={active}
          onOpenModels={onOpenModels}
          onOpenDefaultSettings={onOpenDefaultSettings}
          onOpenSessionSettings={onOpenSessionSettings}
          onNavigate={onNavigate}
        />
      </I18nProvider>,
    );

    return { ...utils, store, onOpenModels, onOpenDefaultSettings, onOpenSessionSettings, onNavigate };
  }

  function renderDashboardWithActivityCenter(active = true) {
    const store = createTestStore({ active_model: "Synthetic-Main.gguf" });
    const onOpenModels = vi.fn();
    const onOpenDefaultSettings = vi.fn();
    const onOpenSessionSettings = vi.fn();
    const onNavigate = vi.fn();

    const utils = render(
      <I18nProvider initialLocale="en">
        <PanelFeedbackProvider>
          <ActivityCenter
            hasActivity={false}
            title="Tasks"
            attentionMessage="Something needs attention"
            globalError={false}
          >
            <PanelFeedbackOutlet />
          </ActivityCenter>
          <Dashboard
            store={store}
            active={active}
            onOpenModels={onOpenModels}
            onOpenDefaultSettings={onOpenDefaultSettings}
            onOpenSessionSettings={onOpenSessionSettings}
            onNavigate={onNavigate}
          />
        </PanelFeedbackProvider>
      </I18nProvider>,
    );

    return { ...utils, store, onOpenModels, onOpenDefaultSettings, onOpenSessionSettings, onNavigate };
  }

  it("renders the CPU, RAM, GPU usage, and VRAM cards in order, both throughput charts, and both consoles simultaneously without tabs", async () => {
    renderDashboard();

    const hwGrid = await screen.findByTestId("dashboard-hardware-grid");
    await waitFor(() => expect(within(hwGrid).getByText("50.0%")).toBeVisible());
    expect(
      within(hwGrid)
        .getAllByRole("heading", { level: 2 })
        .map((heading) => heading.textContent),
    ).toEqual(["CPU", "RAM", "GPU usage", "VRAM"]);
    expect(within(hwGrid).getByText("64%")).toBeVisible();
    expect(within(hwGrid).getByText("37.5%")).toBeVisible();
    expect(within(hwGrid).getByText("24%")).toBeVisible();
    expect(within(hwGrid).getByText("8 cores · 16 threads")).toBeVisible();
    // Every chart spans the same fixed window, whatever the sample spacing.
    expect(within(hwGrid).getAllByText("-120s")).toHaveLength(4);
    expect(within(hwGrid).getByText("Synthetic GPU 24G")).toBeVisible();

    // No tablists exist anywhere in the single-glance dashboard
    expect(screen.queryAllByRole("tab")).toHaveLength(0);

    // Both Prefill and Decode totals + selected breakdown render at once
    const tpZone = screen.getByTestId("dashboard-throughput-zone");
    expect(within(tpZone).getByText("1,842")).toBeVisible();
    expect(within(tpZone).getByText("72.4")).toBeVisible();
    expect(within(tpZone).getByText("Selected 1,200")).toBeVisible();
    expect(within(tpZone).getByText("Selected 45.0")).toBeVisible();

    // Event log and process terminal are both visible without switching tabs
    expect(await screen.findByText("listening on 127.0.0.1:8081")).toBeVisible();
    expect(screen.getByText(/API \/v1\/chat\/completions/)).toBeVisible();

    // Selecting second session updates selected throughput pills, ops bar, and terminal output
    fireEvent.click(screen.getByRole("button", { name: /Synthetic-Coder\.gguf/ }));
    await waitFor(() => expect(screen.getByText("coder worker ready on :8082")).toBeVisible());
    expect(within(tpZone).getByText("Selected 642")).toBeVisible();
    expect(within(tpZone).getByText("Selected 27.4")).toBeVisible();
    expect(screen.getByText("PID 5200")).toBeVisible();
    expect(screen.getByText("http://127.0.0.1:8082/v1")).toBeVisible();
  });

  it("names loaded models by file name like the header, keeping the reported path in the tooltip", async () => {
    const snapshot = buildSyntheticSnapshot();
    snapshot.sessions = snapshot.sessions.map((session) => ({
      ...session,
      model: `C:/AioLM-test/models/library/${session.model}`,
    }));
    streamSnapshots(snapshot);
    renderDashboard();

    const row = await screen.findByRole("button", { name: /Synthetic-Main\.gguf/ });
    expect(row).not.toHaveTextContent("C:/AioLM-test");
    expect(within(row).getByText("Synthetic-Main.gguf")).toHaveAttribute(
      "title",
      "C:/AioLM-test/models/library/Synthetic-Main.gguf",
    );
    // The terminal's session picker uses the same name.
    expect(screen.getByText("Synthetic-Main.gguf (default)")).toBeVisible();
    expect(screen.queryByText((text) => text.includes("C:/AioLM-test"))).not.toBeInTheDocument();
  });

  it("shows initial sample collection while < 4 history samples exist, then distinguishes unsupported GPU sensors", async () => {
    const base = buildSyntheticSnapshot();
    const warmingUp: DashboardSnapshot = {
      ...base,
      system: {
        ...base.system,
        gpus: [
          {
            ...base.system.gpus[0]!,
            vramUsedBytes: null,
            utilizationPercent: null,
            temperatureC: null,
            powerWatts: null,
          },
        ],
        history: buildHistoryPoints(2, true),
      },
    };
    const settledUnavailable: DashboardSnapshot = {
      ...warmingUp,
      system: {
        ...warmingUp.system,
        history: buildHistoryPoints(4, true),
      },
    };

    streamSnapshots(warmingUp, settledUnavailable);

    renderDashboard();
    const hwGrid = await screen.findByTestId("dashboard-hardware-grid");
    expect(within(hwGrid).getAllByText("Collecting resource samples…")).toHaveLength(2);

    // Next refresh transitions settled null sensors into explicit unavailable state
    await waitFor(() => {
      expect(within(hwGrid).getAllByText("Live GPU sensors unavailable")).toHaveLength(2);
    }, { timeout: 2500 });
  });

  it("supports console pause/resume, clear, unload/unload-all, and stops polling when inactive", async () => {
    const { rerender, store, onOpenModels, onNavigate } = renderDashboard(true);
    await screen.findByText("listening on 127.0.0.1:8081");

    const callsWhenActive = vi.mocked(api.dashboardStream).mock.calls.length;
    expect(callsWhenActive).toBeGreaterThanOrEqual(1);

    const pauseBtn = screen.getByRole("button", { name: "Pause" });
    fireEvent.click(pauseBtn);
    expect(pauseBtn).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Resume" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(api.telemetryClearEvents).toHaveBeenCalledOnce());
    expect(api.telemetryClearTerminal).toHaveBeenCalledWith("default");
    expect(screen.getByText("No events recorded yet.")).toBeVisible();

    const sessionsZone = screen.getByTestId("dashboard-sessions-zone");
    fireEvent.click(within(sessionsZone).getByRole("button", { name: "Unload" }));
    await waitFor(() => expect(store.stop).toHaveBeenCalledOnce());

    fireEvent.click(within(sessionsZone).getByRole("button", { name: "Unload all" }));
    await waitFor(() => expect(api.sessionStop).toHaveBeenCalledWith("extra-1"));

    fireEvent.click(within(sessionsZone).getByRole("button", { name: "Load model" }));
    expect(onOpenModels).toHaveBeenCalledOnce();
    fireEvent.click(within(sessionsZone).getByRole("button", { name: /API :8080/ }));
    expect(onNavigate).toHaveBeenCalledWith("api");

    vi.useFakeTimers();
    try {
      rerender(
        <I18nProvider initialLocale="en">
          <Dashboard
            store={store}
            active={false}
            onOpenModels={onOpenModels}
            onOpenDefaultSettings={vi.fn()}
            onOpenSessionSettings={vi.fn()}
            onNavigate={onNavigate}
          />
        </I18nProvider>,
      );
      const countAfterDeactivate = vi.mocked(api.dashboardStream).mock.calls.length;
      await act(async () => {
        vi.advanceTimersByTime(3500);
      });
      expect(vi.mocked(api.dashboardStream).mock.calls.length).toBe(countAfterDeactivate);
    } finally {
      vi.useRealTimers();
    }
  });

  it("follows the GPU holding the most VRAM on multi-GPU hosts and lets the user switch GPUs", async () => {
    const base = buildSyntheticSnapshot();
    const gpus = [
      { index: 0, name: "Synthetic iGPU", vendor: "intel", vramUsedBytes: 1 * GIB, vramTotalBytes: 8 * GIB, utilizationPercent: 5 },
      { index: 1, name: "Synthetic dGPU", vendor: "nvidia", vramUsedBytes: 18 * GIB, vramTotalBytes: 24 * GIB, utilizationPercent: 90 },
    ];
    const multiGpu: DashboardSnapshot = {
      ...base,
      system: {
        ...base.system,
        gpus,
        history: buildHistoryPoints(4).map((point) => ({
          ...point,
          gpus: gpus.map(({ index, vramUsedBytes, vramTotalBytes, utilizationPercent }) => ({
            index,
            vramUsedBytes,
            vramTotalBytes,
            utilizationPercent,
          })),
        })),
      },
    };
    streamSnapshots(multiGpu);

    renderDashboard();
    const hwGrid = await screen.findByTestId("dashboard-hardware-grid");
    const selector = await within(hwGrid).findByRole("combobox", { name: "GPU shown" });
    expect(selector).toHaveTextContent("GPU 1 · Synthetic dGPU");
    expect(within(hwGrid).getByText("75.0%")).toBeVisible();
    expect(within(hwGrid).getByText("90%")).toBeVisible();
    expect(within(hwGrid).getByText("GPU 1 · NVIDIA")).toBeVisible();

    fireEvent.click(selector);
    fireEvent.click(await screen.findByRole("option", { name: "GPU 0 · Synthetic iGPU" }));
    await waitFor(() => expect(within(hwGrid).getByText("12.5%")).toBeVisible());
    expect(within(hwGrid).getByText("5%")).toBeVisible();
    expect(within(hwGrid).getByText("GPU 0 · INTEL")).toBeVisible();
  });

  it("labels model process memory as Model RAM and hides it while no model is loaded", async () => {
    const base = buildSyntheticSnapshot();
    const idle: DashboardSnapshot = {
      ...base,
      sessions: base.sessions.map((session) => ({ ...session, state: "stopped", rssBytes: null })),
    };
    streamSnapshots(base, idle);

    renderDashboard();
    const hwGrid = await screen.findByTestId("dashboard-hardware-grid");
    const ramLabel = await within(hwGrid).findByText("Model RAM 6.00 GiB");
    expect(ramLabel).toHaveAttribute("title", "Resident memory held by loaded model processes");
    expect(within(hwGrid).queryByText(/Model RSS/)).toBeNull();

    await waitFor(() => expect(within(hwGrid).queryByText(/Model RAM/)).toBeNull(), { timeout: 2500 });
    expect(within(hwGrid).queryByText("—")).toBeNull();
  });

  it("pauses the stream while the window is minimized and refreshes as soon as it is restored", async () => {
    let reportMinimized: ((minimized: boolean) => void) | undefined;
    vi.spyOn(desktop, "watchWindowMinimized").mockImplementation(async (onChange) => {
      reportMinimized = onChange;
      onChange(false);
      return () => undefined;
    });

    renderDashboard();
    await screen.findByText("listening on 127.0.0.1:8081");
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
    renderDashboard();
    await screen.findByText("listening on 127.0.0.1:8081");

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

  it("does not display failed or crashed session error strings on the Dashboard", async () => {
    const base = buildSyntheticSnapshot();
    const failedSnapshot: DashboardSnapshot = {
      ...base,
      sessions: [
        {
          ...base.sessions[0]!,
          state: "failed",
          url: null,
          pid: null,
          uptimeSeconds: null,
          rssBytes: null,
          error: "Synthetic CUDA out of memory",
        },
      ],
    };
    streamSnapshots(failedSnapshot);
    renderDashboard();

    const sessionsZone = await screen.findByTestId("dashboard-sessions-zone");
    expect(within(sessionsZone).getByText("Synthetic-Main.gguf")).toBeVisible();
    expect(within(sessionsZone).getByText("Failed")).toBeVisible();
    const workspace = screen.getByTestId("dashboard-workspace");
    expect(within(workspace).queryByText("Synthetic CUDA out of memory")).not.toBeInTheDocument();
  });

  it("lets store.start handle default session start failures without rendering inline or duplicating notices in ActivityCenter", async () => {
    const base = buildSyntheticSnapshot();
    const failedSnapshot: DashboardSnapshot = {
      ...base,
      sessions: [
        {
          ...base.sessions[0]!,
          state: "failed",
          url: null,
          pid: null,
          uptimeSeconds: null,
          rssBytes: null,
          error: "Previous load error",
        },
      ],
    };
    streamSnapshots(failedSnapshot);
    const { store } = renderDashboardWithActivityCenter();
    vi.mocked(store.start).mockRejectedValueOnce(new Error("Synthetic default start failed"));

    const sessionsZone = await screen.findByTestId("dashboard-sessions-zone");
    const callsBefore = vi.mocked(api.dashboardStream).mock.calls.length;
    fireEvent.click(within(sessionsZone).getByRole("button", { name: "Start" }));

    await waitFor(() => expect(store.start).toHaveBeenCalledOnce());
    await waitFor(() => expect(store.refreshStatus).toHaveBeenCalledOnce());
    await waitFor(() => expect(vi.mocked(api.dashboardStream).mock.calls.length).toBeGreaterThan(callsBefore));

    const workspace = screen.getByTestId("dashboard-workspace");
    expect(within(workspace).queryByRole("alert")).not.toBeInTheDocument();
    expect(within(workspace).queryByText("Synthetic default start failed")).not.toBeInTheDocument();

    const popover = screen.getByTestId("activity-center-popover");
    expect(popover).toHaveAttribute("hidden");
    expect(within(popover).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("routes named-session unload errors to ActivityCenter and allows dismissing them", async () => {
    vi.mocked(api.sessionStop).mockRejectedValueOnce(new Error("Synthetic stop failure"));
    renderDashboardWithActivityCenter();

    await screen.findByText("listening on 127.0.0.1:8081");
    fireEvent.click(screen.getByRole("button", { name: /Synthetic-Coder\.gguf/ }));
    await waitFor(() => expect(screen.getByText("coder worker ready on :8082")).toBeVisible());

    const sessionsZone = screen.getByTestId("dashboard-sessions-zone");
    fireEvent.click(within(sessionsZone).getByRole("button", { name: "Unload" }));

    const popover = screen.getByTestId("activity-center-popover");
    await waitFor(() => expect(popover).not.toHaveAttribute("hidden"));
    expect(within(popover).getByRole("alert")).toHaveTextContent("Synthetic stop failure");

    const workspace = screen.getByTestId("dashboard-workspace");
    expect(within(workspace).queryByRole("alert")).not.toBeInTheDocument();
    expect(within(workspace).queryByText("Synthetic stop failure")).not.toBeInTheDocument();

    fireEvent.click(within(popover).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(popover).toHaveAttribute("hidden"));
    expect(within(popover).queryByRole("alert")).not.toBeInTheDocument();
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

      renderDashboardWithActivityCenter();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      const workspace = screen.getByTestId("dashboard-workspace");
      const popover = screen.getByTestId("activity-center-popover");
      expect(within(workspace).queryByRole("status")).not.toBeInTheDocument();
      expect(within(workspace).queryByText("Unable to refresh telemetry snapshot")).not.toBeInTheDocument();
      expect(popover).not.toHaveAttribute("hidden");
      expect(within(popover).getByRole("status")).toHaveTextContent("Unable to refresh telemetry snapshot");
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
