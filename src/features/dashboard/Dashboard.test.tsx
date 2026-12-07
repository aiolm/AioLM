import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as desktop from "../../shared/api/desktop";
import * as api from "../../shared/api/index";
import type { DashboardSnapshot } from "../../shared/api/telemetry";
import { I18nProvider } from "../../shared/i18n/i18n";
import ActivityCenter from "../../shared/ui/centers/ActivityCenter";
import { PanelFeedbackOutlet, PanelFeedbackProvider } from "../../shared/ui/PanelFeedback";
import { createTestStore } from "../../testing/appStore";
import {
  GIB,
  buildHistoryPoints,
  buildSyntheticSnapshot,
  frameFromSnapshot,
} from "../../testing/dashboardTelemetry";
import Dashboard from "./Dashboard";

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

  it("renders the CPU, RAM, GPU usage, and VRAM cards in order, both throughput charts, and a recent-log preview without tabs", async () => {
    const { onNavigate } = renderDashboard();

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

    // The newest events and terminal output preview here; the full console
    // with its controls is the Logs view.
    const preview = screen.getByTestId("logs-preview");
    expect(await within(preview).findByText("listening on 127.0.0.1:8081")).toBeVisible();
    expect(within(preview).getByText(/API \/v1\/chat\/completions/)).toBeVisible();
    expect(screen.queryByTestId("logs-console")).not.toBeInTheDocument();
    expect(within(preview).queryByRole("button", { name: "Pause" })).not.toBeInTheDocument();
    fireEvent.click(within(preview).getByRole("button", { name: "Open logs" }));
    expect(onNavigate).toHaveBeenCalledWith("logs");

    // Selecting second session updates selected throughput pills, the ops bar,
    // and the previewed terminal
    fireEvent.click(screen.getByRole("button", { name: /Synthetic-Coder\.gguf/ }));
    await waitFor(() => expect(within(tpZone).getByText("Selected 642")).toBeVisible());
    expect(within(tpZone).getByText("Selected 27.4")).toBeVisible();
    expect(screen.getByText("PID 5200")).toBeVisible();
    expect(screen.getByText("http://127.0.0.1:8082/v1")).toBeVisible();
    await waitFor(() =>
      expect(within(preview).getByText("coder worker ready on :8082")).toBeVisible(),
    );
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

  it("supports unload/unload-all and stops polling when inactive", async () => {
    const { rerender, store, onOpenModels, onNavigate } = renderDashboard(true);
    await screen.findByText("Synthetic GPU 24G");

    const callsWhenActive = vi.mocked(api.dashboardStream).mock.calls.length;
    expect(callsWhenActive).toBeGreaterThanOrEqual(1);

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
    await screen.findByText("Synthetic GPU 24G");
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
    await screen.findByText("Synthetic GPU 24G");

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

    await screen.findByText("Synthetic GPU 24G");
    fireEvent.click(screen.getByRole("button", { name: /Synthetic-Coder\.gguf/ }));
    await waitFor(() => expect(screen.getByText("Selected 642")).toBeVisible());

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
