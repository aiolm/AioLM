import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as desktop from "@/shared/api/desktop";
import * as api from "@/shared/api/index";
import { publishRuntimeCatalog, type ProviderDescription } from "@/shared/api/providers";
import type { DashboardSnapshot } from "@/shared/api/telemetry";
import { I18nProvider } from "@/shared/i18n/i18n";
import ActivityCenter from "@/app/components/centers/ActivityCenter";
import { PanelFeedbackOutlet, PanelFeedbackProvider } from "@/shared/components/feedback/PanelFeedback";
import { createTestStore } from "@/testing/appStore";
import {
  GIB,
  buildHistoryPoints,
  buildSyntheticSnapshot,
  frameFromSnapshot,
} from "@/testing/dashboardTelemetry";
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
    const onNavigate = vi.fn();

    const utils = render(
      <I18nProvider initialLocale="en">
        <Dashboard
          store={store}
          active={active}
          onOpenModels={onOpenModels}
          onNavigate={onNavigate}
        />
      </I18nProvider>,
    );

    return { ...utils, store, onOpenModels, onNavigate };
  }

  function renderDashboardWithActivityCenter(active = true) {
    const store = createTestStore({ active_model: "Synthetic-Main.gguf" });
    const onOpenModels = vi.fn();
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
            onNavigate={onNavigate}
          />
        </PanelFeedbackProvider>
      </I18nProvider>,
    );

    return { ...utils, store, onOpenModels, onNavigate };
  }

  it("renders the CPU, RAM, GPU usage, and VRAM cards in order, the unified throughput view, and a recent-log preview without tabs or dropdowns", async () => {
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
    expect(within(hwGrid).getByText("4.65 GHz")).toBeVisible();
    expect(within(hwGrid).getByText("DDR5 · 5600 MT/s")).toBeVisible();
    expect(within(hwGrid).getByText("62°C · 210 W")).toBeVisible();
    // Every chart spans the same fixed window, whatever the sample spacing.
    expect(within(hwGrid).getAllByText("-120s")).toHaveLength(4);
    expect(within(hwGrid).getByText("Synthetic GPU 24G")).toBeVisible();
    expect(within(hwGrid).getByText("12.0 / 24.0 GiB")).toBeVisible();
    const ramCard = within(hwGrid).getByRole("heading", { name: "RAM" }).closest("article")!;
    expect(within(ramCard).getByText("GPU share of RAM · 1.00 GiB")).toBeVisible();
    expect(within(hwGrid).getByText("Dedicated memory")).toBeVisible();
    expect(within(hwGrid).getByText("Synthetic GPU 24G")).toBeVisible();

    // No tablists exist anywhere in the single-glance dashboard
    expect(screen.queryAllByRole("tab")).toHaveLength(0);

    // Throughput shows totals + overall combined Prefill/Decode cards + per-model comparison table
    const tpZone = screen.getByTestId("dashboard-throughput-zone");
    expect(within(tpZone).queryByRole("combobox")).not.toBeInTheDocument();
    expect(within(tpZone).getByText("12 reqs")).toBeVisible();
    expect(within(tpZone).getByText("1 active")).toBeVisible();
    expect(within(tpZone).getByText("Input 2k")).toBeVisible();
    expect(within(tpZone).getByText("Output 512")).toBeVisible();

    expect(within(tpZone).getAllByText("Overall")).toHaveLength(2);
    expect(within(tpZone).getByText("1,842")).toBeVisible();
    expect(within(tpZone).getByText("72.4")).toBeVisible();
    expect(within(tpZone).getAllByText("Live")).toHaveLength(2);
    expect(within(tpZone).getByText("Avg 1,500 tok/s")).toBeVisible();
    expect(within(tpZone).getByText(/TTFT 280ms/)).toBeVisible();
    expect(within(tpZone).getByText("Avg 60.0 tok/s")).toBeVisible();

    const tableRegion = within(tpZone).getByRole("region", { name: "Per-model average throughput" });
    expect(within(tableRegion).getByText("Synthetic-Main.gguf")).toBeVisible();
    expect(within(tableRegion).getByText("1,000 tok/s")).toBeVisible();
    expect(within(tableRegion).getByText("40.0 tok/s")).toBeVisible();
    expect(within(tableRegion).getByText("Synthetic-Coder.gguf")).toBeVisible();
    expect(within(tableRegion).getByText("~500 tok/s")).toBeVisible();
    expect(within(tableRegion).getByText("20.0 tok/s")).toBeVisible();
    expect(within(tableRegion).queryByRole("button")).not.toBeInTheDocument();

    // Events and terminal output preview here with one Clear for both; pausing,
    // copying and the full console are the Logs view.
    const preview = screen.getByTestId("logs-preview");
    expect(await within(preview).findByText("listening on 127.0.0.1:8081")).toBeVisible();
    expect(within(preview).getByText(/API \/v1\/chat\/completions/)).toBeVisible();
    expect(screen.queryByTestId("logs-console")).not.toBeInTheDocument();
    expect(within(preview).queryByRole("button", { name: "Pause" })).not.toBeInTheDocument();
    fireEvent.click(within(preview).getByRole("button", { name: "Open logs" }));
    expect(onNavigate).toHaveBeenCalledWith("logs");

    // Selecting second session updates the ops bar and previewed terminal without changing throughput
    const sessionsZone = screen.getByTestId("dashboard-sessions-zone");
    fireEvent.click(within(sessionsZone).getByRole("button", { name: /Synthetic-Coder\.gguf/ }));
    await waitFor(() => expect(screen.getByText("PID 5200")).toBeVisible());
    expect(screen.getByText("http://127.0.0.1:8082/v1")).toBeVisible();
    expect(within(tpZone).getByText("1,842")).toBeVisible();
    await waitFor(() =>
      expect(within(preview).getByText("coder worker ready on :8082")).toBeVisible(),
    );
  });

  it("omits delta vs average while showing last rates and overall TTFT fallback when idle, and renders empty state with no models", async () => {
    const base = buildSyntheticSnapshot();
    const idleSnapshot: DashboardSnapshot = {
      ...base,
      throughput: {
        ...base.throughput,
        livePpTps: null,
        liveTgTps: null,
        lastTtftMs: null,
        avgTtftMs: 260,
      },
    };
    const emptySnapshot: DashboardSnapshot = {
      ...idleSnapshot,
      sessions: [],
      modelThroughput: [],
      throughputHistory: [],
      throughput: {
        livePpTps: null,
        liveTgTps: null,
        lastPpTps: null,
        lastTgTps: null,
        avgPpTps: null,
        avgTgTps: null,
        lastTtftMs: null,
        avgTtftMs: null,
        completedRequests: 0,
        totalPromptTokens: 0,
        totalDecodeTokens: 0,
      },
    };
    streamSnapshots(idleSnapshot, emptySnapshot);
    renderDashboard();

    const tpZone = await screen.findByTestId("dashboard-throughput-zone");
    expect(within(tpZone).queryByText("Live")).not.toBeInTheDocument();
    expect(tpZone.querySelector(".dashboard-kpi-delta")).toBeNull();
    expect(within(tpZone).queryByText("+22.8%")).not.toBeInTheDocument();
    expect(within(tpZone).queryByText("+20.7%")).not.toBeInTheDocument();
    expect(within(tpZone).getByText("1,842")).toBeVisible();
    expect(within(tpZone).getByText("72.4")).toBeVisible();
    expect(within(tpZone).getByText("Avg 1,500 tok/s")).toBeVisible();
    expect(within(tpZone).getByText("Avg 60.0 tok/s")).toBeVisible();
    expect(within(tpZone).getByText(/TTFT 260ms/)).toBeVisible();

    await waitFor(() => {
      expect(
        within(tpZone).getByText("Send a chat or API request to compare model speeds."),
      ).toBeVisible();
    }, { timeout: 2500 });
  });

  it("names loaded models by file name like the header, keeping the reported path in the tooltip", async () => {
    const snapshot = buildSyntheticSnapshot();
    snapshot.sessions = snapshot.sessions.map((session) => ({
      ...session,
      model: `C:/AioLM-test/models/library/${session.model}`,
    }));
    streamSnapshots(snapshot);
    renderDashboard();

    const sessionsZone = await screen.findByTestId("dashboard-sessions-zone");
    const row = await within(sessionsZone).findByRole("button", { name: /Synthetic-Main\.gguf/ });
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
            localUsedBytes: null,
            sharedUsedBytes: null,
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
    expect(within(hwGrid).queryByText("Active GPU engine max")).toBeNull();
    const gpuCard = within(hwGrid).getByRole("heading", { name: "GPU usage" }).closest("article")!;
    expect(gpuCard.querySelector(".dashboard-hw-amount")).toHaveTextContent("—");
    expect(within(hwGrid).getByRole("heading", { name: "VRAM" })).toBeVisible();

    // Next refresh transitions settled null sensors into explicit unavailable state
    await waitFor(() => {
      expect(within(hwGrid).getAllByText("Live GPU sensors unavailable")).toHaveLength(2);
    }, { timeout: 2500 });
  });

  it("shows unified memory for Apple Silicon and omits RAM subline without fallbacks when unknown", async () => {
    const base = buildSyntheticSnapshot();
    const appleSnapshot: DashboardSnapshot = {
      ...base,
      system: {
        ...base.system,
        cpuFrequencyMhz: 3504,
        ramType: "LPDDR5",
        ramSpeedMts: null,
        ramUnified: true,
      },
    };
    const unknownRamSnapshot: DashboardSnapshot = {
      ...base,
      system: {
        ...base.system,
        cpuFrequencyMhz: null,
        ramType: null,
        ramSpeedMts: null,
        ramUnified: false,
      },
    };
    streamSnapshots(appleSnapshot, unknownRamSnapshot);

    renderDashboard();
    const hwGrid = await screen.findByTestId("dashboard-hardware-grid");
    expect(within(hwGrid).getByText("8 cores · 16 threads")).toBeVisible();
    expect(within(hwGrid).getByText("3.50 GHz")).toBeVisible();
    expect(within(hwGrid).getByRole("heading", { name: "Unified memory" })).toBeVisible();
    expect(within(hwGrid).getByText("LPDDR5")).toBeVisible();

    await waitFor(() => {
      expect(within(hwGrid).queryByText("LPDDR5")).not.toBeInTheDocument();
    }, { timeout: 2500 });
    expect(within(hwGrid).getByRole("heading", { name: "RAM" })).toBeVisible();
    expect(within(hwGrid).getByText("8 cores · 16 threads")).toBeVisible();
    expect(within(hwGrid).queryByText(/MT\/s|Unified memory/)).toBeNull();
  });

  it("supports unload/unload-all and stops polling when inactive", async () => {
    const { rerender, store, onOpenModels, onNavigate } = renderDashboard(true);
    await screen.findByText("Synthetic GPU 24G");

    const callsWhenActive = vi.mocked(api.dashboardStream).mock.calls.length;
    expect(callsWhenActive).toBeGreaterThanOrEqual(1);

    const sessionsZone = screen.getByTestId("dashboard-sessions-zone");
    fireEvent.click(within(sessionsZone).getByRole("button", { name: "Unload model" }));
    await waitFor(() => expect(store.stop).toHaveBeenCalledOnce());

    fireEvent.click(within(sessionsZone).getByRole("button", { name: "Unload all" }));
    await waitFor(() => expect(api.sessionStop).toHaveBeenCalledWith("extra-1"));

    fireEvent.click(within(sessionsZone).getByRole("button", { name: "Load model" }));
    expect(onOpenModels).toHaveBeenCalledOnce();
    fireEvent.click(within(sessionsZone).getByRole("button", { name: /API server :8080/ }));
    expect(onNavigate).toHaveBeenCalledWith("api");

    vi.useFakeTimers();
    try {
      rerender(
        <I18nProvider initialLocale="en">
          <Dashboard
            store={store}
            active={false}
            onOpenModels={onOpenModels}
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

  function withGpus(gpus: DashboardSnapshot["system"]["gpus"]): DashboardSnapshot {
    const base = buildSyntheticSnapshot();
    return {
      ...base,
      system: {
        ...base.system,
        gpus,
        history: buildHistoryPoints(4).map((point) => ({
          ...point,
          gpus: gpus.map((gpu) => ({
            deviceKey: gpu.deviceKey,
            localUsedBytes: gpu.localUsedBytes,
            localTotalBytes: gpu.localTotalBytes,
            sharedUsedBytes: gpu.sharedUsedBytes,
            utilizationPercent: gpu.utilizationPercent,
          })),
        })),
      },
    };
  }

  const syntheticIgpu = {
    deviceKey: "luid:00000000_0000b001",
    index: 0,
    name: "Synthetic iGPU",
    vendor: "intel",
    localMemoryKind: "none" as const,
    sharedUsedBytes: 1 * GIB,
    sharedLimitBytes: 8 * GIB,
    utilizationPercent: 5,
  };
  const syntheticDgpu = {
    deviceKey: "pci:00000000:01:00.0",
    index: 1,
    name: "Synthetic dGPU",
    vendor: "nvidia",
    localMemoryKind: "dedicated" as const,
    localUsedBytes: 18 * GIB,
    localTotalBytes: 24 * GIB,
    sharedUsedBytes: null,
    utilizationPercent: 90,
  };

  function openMemoryDetails(scope: HTMLElement) {
    fireEvent.focus(within(scope).getByRole("button", { name: "GPU memory details" }));
    const details = screen.getByRole("tooltip");
    expect(details).toHaveClass("is-open");
    return details;
  }

  it("follows the GPU holding the most memory on multi-GPU hosts and lets the user switch GPUs", async () => {
    const discreteGpu = { ...syntheticDgpu, sharedUsedBytes: GIB / 2, sharedLimitBytes: 16 * GIB };
    streamSnapshots(withGpus([syntheticIgpu, discreteGpu]));

    renderDashboard();
    const hwGrid = await screen.findByTestId("dashboard-hardware-grid");
    const selector = await within(hwGrid).findByRole("combobox", { name: "GPU shown" });
    expect(selector).toHaveTextContent("GPU 1 · Synthetic dGPU");
    expect(within(hwGrid).getByText("75.0%")).toBeVisible();
    expect(within(hwGrid).getByText("90%")).toBeVisible();
    expect(within(hwGrid).getByText("Dedicated memory")).toBeVisible();
    const ramCard = within(hwGrid).getByRole("heading", { name: "RAM" }).closest("article")!;
    expect(within(ramCard).getByText("GPU share of RAM · 512 MiB")).toBeVisible();
    expect(openMemoryDetails(ramCard)).toHaveTextContent("The GPU can use system RAM even when it has free VRAM.");

    fireEvent.click(selector);
    fireEvent.click(await screen.findByRole("option", { name: "GPU 0 · Synthetic iGPU" }));
    await waitFor(() => expect(within(hwGrid).getByText("5%")).toBeVisible());
    expect(within(hwGrid).queryByRole("heading", { name: "VRAM" })).toBeNull();
    expect(within(ramCard).getByText("GPU share of RAM · 1.00 GiB")).toBeVisible();
    expect(openMemoryDetails(ramCard)).toHaveTextContent("Shared limit 8.00 GiB");

    fireEvent.click(selector);
    fireEvent.click(await screen.findByRole("option", { name: "GPU 1 · Synthetic dGPU" }));
    expect(await within(hwGrid).findByRole("heading", { name: "VRAM" })).toBeVisible();
    expect(within(ramCard).getByText("GPU share of RAM · 512 MiB")).toBeVisible();
    expect(within(ramCard).queryByText("GPU share of RAM · 1.00 GiB")).toBeNull();
  });

  it("shows shared GPU memory under RAM with only the three hardware charts", async () => {
    streamSnapshots(withGpus([syntheticIgpu]));

    renderDashboard();
    const hwGrid = await screen.findByTestId("dashboard-hardware-grid");
    const ramCard = within(hwGrid).getByRole("heading", { name: "RAM" }).closest("article")!;
    expect(await within(ramCard).findByText("GPU share of RAM · 1.00 GiB")).toBeVisible();
    expect(
      within(hwGrid)
        .getAllByRole("heading", { level: 2 })
        .map((heading) => heading.textContent),
    ).toEqual(["CPU", "RAM", "GPU usage"]);
    expect(openMemoryDetails(ramCard)).toHaveTextContent("Shared limit 8.00 GiB");
    expect(within(hwGrid).getAllByText("-120s")).toHaveLength(3);
    expect(within(ramCard).getByText("24.0 / 64.0 GiB")).toBeVisible();
  });

  it.each(["reserved", "reported"] as const)("charts %s 32 GiB VRAM and shows its usage percentage", async (kind) => {
    streamSnapshots(
      withGpus([
        {
          deviceKey: "luid:00000000_0000c002",
          index: 0,
          name: "Synthetic APU",
          vendor: "amd",
          localMemoryKind: kind,
          localUsedBytes: 8 * GIB,
          localTotalBytes: 32 * GIB,
          sharedUsedBytes: 2 * GIB,
          sharedLimitBytes: 48 * GIB,
          utilizationPercent: 12,
        },
      ]),
    );

    renderDashboard();
    const hwGrid = await screen.findByTestId("dashboard-hardware-grid");
    await waitFor(() => expect(within(hwGrid).getByText("8.00 / 32.0 GiB")).toBeVisible());
    const memoryCard = within(hwGrid).getByRole("heading", { name: "VRAM" }).closest("article")!;
    expect(within(memoryCard).getByText("25.0%")).toBeVisible();
    expect(within(memoryCard).getByText(kind === "reserved" ? "Reserved RAM" : "Dedicated memory")).toBeVisible();
    expect(memoryCard.querySelector(".dashboard-chart-y-axis")).toHaveTextContent("32 GiB");
    expect(memoryCard.querySelector(".dashboard-chart-y-axis")).toHaveTextContent("16 GiB");
    expect(memoryCard).not.toHaveTextContent(/48\.0 GiB|Shared limit|Synthetic APU|kind not confirmed/);
  });

  it("keeps a driver-reported size of unknown kind visible without pairing it with usage", async () => {
    streamSnapshots(
      withGpus([
        {
          deviceKey: "luid:00000000_0000c001",
          index: 0,
          name: "Synthetic APU",
          vendor: "amd",
          localMemoryKind: "unknown",
          localTotalBytes: 32 * GIB,
          sharedUsedBytes: 2 * GIB,
          sharedLimitBytes: 64 * GIB,
          utilizationPercent: 12,
        },
      ]),
    );

    renderDashboard();
    const hwGrid = await screen.findByTestId("dashboard-hardware-grid");
    const ramCard = within(hwGrid).getByRole("heading", { name: "RAM" }).closest("article")!;
    expect(await within(ramCard).findByText("GPU share of RAM · 2.00 GiB")).toBeVisible();
    const details = openMemoryDetails(ramCard);
    expect(details).toHaveTextContent("Reported capacity 32.0 GiB");
    expect(details).toHaveTextContent("Shared limit 64.0 GiB");
    expect(details).not.toHaveTextContent("kind not confirmed");
    expect(within(hwGrid).queryByRole("heading", { name: "VRAM" })).toBeNull();
    expect(within(hwGrid).queryByText(/\/ 32\.0 GiB/)).toBeNull();
  });

  it("lists separately reported local capacities without turning them into a utilization ratio", async () => {
    streamSnapshots(withGpus([{
      ...syntheticDgpu,
      localMemoryKind: "unknown",
      localUsedBytes: null,
      localTotalBytes: 16 * GIB,
      additionalDedicatedSystemBytes: 2 * GIB,
    }]));

    renderDashboard();
    const hwGrid = await screen.findByTestId("dashboard-hardware-grid");
    const gpuCard = within(hwGrid).getByRole("heading", { name: "GPU usage" }).closest("article")!;
    await within(gpuCard).findByRole("button", { name: "GPU memory details" });
    const details = openMemoryDetails(gpuCard);
    expect(details).toHaveTextContent("Reported capacity 16.0 GiB");
    expect(details).toHaveTextContent("Reserved from system memory 2.00 GiB");
    expect(gpuCard).not.toHaveTextContent(/\/|100\.0%/);
    expect(within(hwGrid).queryByText(/GPU share of RAM/)).toBeNull();
  });

  it("shows the local capacity by itself when the usage reading exceeds it", async () => {
    streamSnapshots(withGpus([{ ...syntheticDgpu, localUsedBytes: 28 * GIB }]));

    renderDashboard();
    const hwGrid = await screen.findByTestId("dashboard-hardware-grid");
    const memoryCard = (await within(hwGrid).findByRole("heading", { name: "VRAM" })).closest("article")!;
    expect(await within(memoryCard).findByText("24.0 GiB")).toBeVisible();
    expect(memoryCard).not.toHaveTextContent(/28\.0 GiB|100\.0%/);
  });

  it("shows unified GPU memory usage and its working-set recommendation without a capacity graph", async () => {
    const snapshot = withGpus([
      {
        deviceKey: "ioreg:0x1000000a1",
        index: 0,
        name: "Synthetic Apple GPU",
        vendor: "apple",
        localMemoryKind: "none",
        sharedUsedBytes: 2 * GIB,
        recommendedWorkingSetBytes: 24 * GIB,
        utilizationPercent: 12,
      },
    ]);
    snapshot.system.ramUnified = true;
    streamSnapshots(snapshot);

    renderDashboard();
    const hwGrid = await screen.findByTestId("dashboard-hardware-grid");
    const ramCard = (await within(hwGrid).findByRole("heading", { name: "Unified memory" })).closest("article")!;
    expect(await within(ramCard).findByText("GPU share of RAM · 2.00 GiB")).toBeVisible();
    expect(openMemoryDetails(ramCard)).toHaveTextContent("Metal recommended working set 24.0 GiB");
    expect(within(hwGrid).getAllByText("-120s")).toHaveLength(3);
  });

  it.each([[0, "0.00 GiB"], [null, "not measured"]])(
    "distinguishes a shared GPU memory reading of %s from an unavailable reading",
    async (sharedUsedBytes, amount) => {
      streamSnapshots(withGpus([{ ...syntheticIgpu, sharedUsedBytes }]));
      renderDashboard();
      expect(await screen.findByText(`GPU share of RAM · ${amount}`)).toBeVisible();
    },
  );

  it("clears the preview event log and terminal together", async () => {
    let eventsCleared = false;
    let terminalCleared = false;
    vi.spyOn(api, "telemetryClearEvents").mockImplementation(async () => {
      eventsCleared = true;
    });
    vi.spyOn(api, "telemetryClearTerminal").mockImplementation(async () => {
      terminalCleared = true;
    });
    const output = Array.from({ length: 3 }, (_, index) => ({
      seq: index + 1,
      timestampMs: 1_700_000_000_000 + index,
      stream: "stdout" as const,
      text: `synthetic output line ${index + 1}`,
    }));
    vi.mocked(api.dashboardStream).mockImplementation(async (cursor) => {
      const base = buildSyntheticSnapshot();
      const frame = frameFromSnapshot(eventsCleared ? { ...base, events: [] } : base, cursor);
      if (!frame.terminal) return frame;
      const lines = terminalCleared ? [] : output;
      return { ...frame, terminal: { ...frame.terminal, lines, lastSeq: lines.length } };
    });

    renderDashboard();
    const preview = await screen.findByTestId("logs-preview");
    const terminal = within(preview).getByRole("log", { name: "Process terminal · stdout / stderr" });
    expect(await within(terminal).findByText("synthetic output line 3")).toBeInTheDocument();
    expect(within(preview).getByText(/API \/v1\/chat\/completions/)).toBeVisible();

    fireEvent.click(within(preview).getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(api.telemetryClearEvents).toHaveBeenCalledOnce());
    expect(api.telemetryClearTerminal).toHaveBeenCalledWith("default");
    expect(await within(preview).findByText("No events recorded yet.")).toBeVisible();
    expect(
      await within(preview).findByText("No process output captured for this session yet."),
    ).toBeVisible();
    expect(within(preview).getByRole("button", { name: "Clear" })).toBeDisabled();
  });

  it("resets the overall and per-model inference speeds from the throughput header", async () => {
    let reset = false;
    vi.spyOn(api, "telemetryResetThroughput").mockImplementation(async () => {
      reset = true;
    });
    const zeroed = {
      livePpTps: null,
      liveTgTps: null,
      lastPpTps: null,
      lastTgTps: null,
      avgPpTps: null,
      avgTgTps: null,
      lastTtftMs: null,
      avgTtftMs: null,
      completedRequests: 0,
      totalPromptTokens: 0,
      totalDecodeTokens: 0,
    };
    vi.mocked(api.dashboardStream).mockImplementation(async (cursor) => {
      const base = buildSyntheticSnapshot();
      const snapshot: DashboardSnapshot = reset
        ? {
            ...base,
            throughput: zeroed,
            modelThroughput: [],
            throughputHistory: [],
            sessions: base.sessions.map((session) => ({
              ...session,
              activeRequests: 0,
              throughput: zeroed,
            })),
          }
        : base;
      return frameFromSnapshot(snapshot, cursor);
    });

    renderDashboard();
    const tpZone = await screen.findByTestId("dashboard-throughput-zone");
    expect(await within(tpZone).findByText("12 reqs")).toBeVisible();
    const resetButton = within(tpZone).getByRole("button", { name: "Reset" });
    expect(resetButton).toBeEnabled();

    fireEvent.click(resetButton);
    await waitFor(() => expect(api.telemetryResetThroughput).toHaveBeenCalledOnce());
    expect(await within(tpZone).findByText("0 reqs")).toBeVisible();
    expect(within(tpZone).getByText("Input 0")).toBeVisible();
    expect(within(tpZone).queryByText("Avg 1,500 tok/s")).not.toBeInTheDocument();
    const tableRegion = within(tpZone).getByRole("region", { name: "Per-model average throughput" });
    expect(within(tableRegion).queryByText("1,000 tok/s")).not.toBeInTheDocument();
    expect(within(tableRegion).queryByText("~500 tok/s")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(within(tpZone).getByRole("button", { name: "Reset" })).toBeDisabled(),
    );
  });

  it("labels loaded model rows by what each figure measures without duplicating throughput rates", async () => {
    const base = buildSyntheticSnapshot();
    // An external Python runtime is keyed by its interpreter path digest.
    const digest = "f".repeat(48);
    streamSnapshots({
      ...base,
      sessions: [base.sessions[0]!, { ...base.sessions[1]!, runtimeId: `external-${digest}` }],
    });

    renderDashboard();
    const hwGrid = await screen.findByTestId("dashboard-hardware-grid");
    const zone = await screen.findByTestId("dashboard-sessions-zone");
    const busyRow = await within(zone).findByRole("button", { name: /Synthetic-Main\.gguf/ });
    const idleRow = within(zone).getByRole("button", { name: /Synthetic-Coder\.gguf/ });

    // Process memory is not a model's RAM share, so the host RAM card no longer sums it.
    expect(within(hwGrid).queryByText(/Model RAM|Process memory/)).toBeNull();

    // A loaded model is "Inferring" only while a request is in progress.
    expect(within(busyRow).getByText("Inferring")).toBeVisible();
    expect(within(idleRow).getByText("Loaded")).toBeVisible();
    expect(within(zone).queryByText("Running")).toBeNull();

    // Prefill/Decode rates and process memory stay out of Loaded models rows.
    expect(within(zone).queryByText(/Prefill|Decode/)).toBeNull();
    expect(within(zone).queryByText(/Process memory|GiB/)).toBeNull();

    const busyActive = within(busyRow).getByText("1 in progress");
    const idleActive = within(idleRow).getByText("0 in progress");
    expect(busyActive).toBeVisible();
    expect(idleActive).toBeVisible();
    expect(busyActive.getAttribute("title")).toBe("Requests this model is processing now");
    expect(idleActive.getAttribute("title")).toBe("Requests this model is processing now");

    const expectedStates = ["Loaded", "Inferring", "Loading", "Unloading", "Stopped", "Failed", "Crashed"];
    for (const row of [busyRow, idleRow]) {
      const sizingLabels = [...row.querySelectorAll(".dashboard-session-status .stable-label-size")]
        .map((node) => node.getAttribute("data-label"));
      expect(sizingLabels).toEqual(expectedStates);
    }

    // A runtime's digest key is hidden with its prefix; a readable runtime id stays.
    expect(busyRow.querySelector(".dashboard-session-meta")).toHaveTextContent("vulkan");
    const idleMeta = idleRow.querySelector(".dashboard-session-meta");
    expect(idleMeta).not.toHaveTextContent(digest);
    expect(idleMeta).not.toHaveTextContent("external");
    expect(idleMeta).toHaveTextContent(/vLLM\s+:8082/);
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

  it.each(["stopped", "failed", "crashed"] as const)("opens model selection for a %s session even when a startup model is saved", async (state) => {
    const base = buildSyntheticSnapshot();
    const failedSnapshot: DashboardSnapshot = {
      ...base,
      sessions: [
        {
          ...base.sessions[0]!,
          state,
          url: null,
          pid: null,
          uptimeSeconds: null,
          rssBytes: null,
          error: "Previous load error",
        },
      ],
    };
    streamSnapshots(failedSnapshot);
    const { store, onOpenModels, onNavigate } = renderDashboard();
    const zone = within(await screen.findByTestId("dashboard-sessions-zone"));
    await zone.findByRole("button", { name: /Default.*(Stopped|Failed|Crashed)/ });
    expect(zone.queryByRole("button", { name: /^(Settings|Start|Unload model)$/ })).not.toBeInTheDocument();

    fireEvent.click(zone.getByRole("button", { name: "Load model" }));
    expect(onOpenModels).toHaveBeenCalledOnce();
    fireEvent.click(zone.getByRole("button", { name: /API server :8080/ }));
    expect(onNavigate).toHaveBeenCalledWith("api");
    expect(store.start).not.toHaveBeenCalled();
  });

  it("routes named-session unload errors to ActivityCenter and allows dismissing them", async () => {
    vi.mocked(api.sessionStop).mockRejectedValueOnce(new Error("Synthetic stop failure"));
    renderDashboardWithActivityCenter();

    await screen.findByText("Synthetic GPU 24G");
    const sessionsZone = screen.getByTestId("dashboard-sessions-zone");
    fireEvent.click(within(sessionsZone).getByRole("button", { name: /Synthetic-Coder\.gguf/ }));
    await waitFor(() => expect(screen.getByText("PID 5200")).toBeVisible());

    fireEvent.click(within(sessionsZone).getByRole("button", { name: "Unload model" }));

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

  it("hides redundant session names across GGUF and non-GGUF models while overlaying saved custom names", async () => {
    const base = buildSyntheticSnapshot();
    const snapshot: DashboardSnapshot = {
      ...base,
      sessions: [
        base.sessions[0]!,
        {
          ...base.sessions[1]!,
          id: "auto-gguf",
          name: "Inkling-2-Mini-UD-Q4_K_XL.gguf",
          model: "Inkling-2-Mini-UD-Q4_K_XL.gguf",
        },
        {
          ...base.sessions[1]!,
          id: "auto-safe",
          name: "Qwen3-4B-MLX",
          model: "Qwen3-4B-MLX",
        },
        {
          ...base.sessions[1]!,
          id: "custom-saved",
          name: "runtime-model-alias",
          model: "model.safetensors",
        },
      ],
    };
    streamSnapshots(snapshot);

    const store = createTestStore({
      active_model: "Synthetic-Main.gguf",
      sessions: [
        {
          id: "custom-saved",
          name: "Vision workspace",
          enabled: true,
          models: { primary_model: "/models/model-0001-of-0002.safetensors", mmproj: "", draft_model: "" },
          gpu: { gpu_ids: [], main_gpu: null, split_mode: "none", tensor_split: [], draft_gpu_id: null },
        },
      ],
    });
    render(
      <I18nProvider initialLocale="en">
        <Dashboard
          store={store}
          active
          onOpenModels={vi.fn()}
          onNavigate={vi.fn()}
        />
      </I18nProvider>,
    );

    const sessionsZone = await screen.findByTestId("dashboard-sessions-zone");
    const ggufRow = await within(sessionsZone).findByRole("button", {
      name: /Inkling-2-Mini-UD-Q4_K_XL\.gguf/,
    });
    expect(ggufRow.querySelector(".dashboard-session-meta")).not.toHaveTextContent("Inkling-2-Mini-UD-Q4_K_XL");

    const nonGgufRow = within(sessionsZone).getByRole("button", { name: /Qwen3-4B-MLX/ });
    expect(nonGgufRow.querySelector(".dashboard-session-meta")).not.toHaveTextContent("Qwen3-4B-MLX");

    const customRow = within(sessionsZone).getByRole("button", { name: /model\.safetensors/ });
    expect(customRow.querySelector(".dashboard-session-meta")).toHaveTextContent(/^Vision workspace\b/);

    const defaultRow = within(sessionsZone).getByRole("button", { name: /Synthetic-Main\.gguf/ });
    expect(defaultRow.querySelector(".dashboard-session-meta")).toHaveTextContent(/^Default\b/);
  });

  it("names an automatically connected engine instead of its connection ID", async () => {
    const engineId = "custom.auto-0123456789abcdef";
    const base = buildSyntheticSnapshot();
    streamSnapshots({
      ...base,
      sessions: [{ ...base.sessions[0]!, provider: engineId, runtimeId: "connection-0123456789abcdef" }],
    });
    renderDashboard();

    const sessionsZone = await screen.findByTestId("dashboard-sessions-zone");
    const meta = await waitFor(() => {
      const element = sessionsZone.querySelector(".dashboard-session-meta");
      expect(element).toHaveTextContent("Inference engine");
      return element!;
    });
    expect(meta).not.toHaveTextContent("0123456789abcdef");
    expect(meta).not.toHaveTextContent("connection");

    act(() => publishRuntimeCatalog([{ id: engineId, engine: "synthetic-server", server: "openai-v1", availability: { supported: true, detail: "" }, options: [] } as unknown as ProviderDescription]));
    await waitFor(() => expect(meta).toHaveTextContent("synthetic-server"));
    expect(meta).not.toHaveTextContent("custom.auto");
    act(() => publishRuntimeCatalog([]));
  });

  it("suppresses stale model, provider, runtimeId, and port on stopped session rows", async () => {
    const base = buildSyntheticSnapshot();
    const snapshot: DashboardSnapshot = {
      ...base,
      sessions: [
        {
          ...base.sessions[0]!,
          state: "stopped",
          model: "Stale-Stopped.gguf",
          provider: "llama.cpp",
          runtimeId: "vulkan",
          url: "http://127.0.0.1:8081/v1",
          pid: null,
          uptimeSeconds: null,
        },
      ],
    };
    streamSnapshots(snapshot);
    renderDashboard();

    const sessionsZone = await screen.findByTestId("dashboard-sessions-zone");
    const row = await within(sessionsZone).findByRole("button", { name: /No model configured/ });
    expect(row).not.toHaveTextContent("Stale-Stopped.gguf");
    expect(row).not.toHaveTextContent("llama.cpp");
    expect(row).not.toHaveTextContent("vulkan");
    expect(row).not.toHaveTextContent(":8081");
    expect(row.querySelector(".dashboard-session-model")).not.toHaveAttribute("title");
  });

  it("shows accurate running/capacity and queued counts with factual LM Studio-style progress rows and no indeterminate sliding bars", async () => {
    const base = buildSyntheticSnapshot();
    const idleSnapshot: DashboardSnapshot = {
      ...base,
      sessions: base.sessions.map((s) => ({
        ...s,
        activeRequests: 0,
        queue: { running: 0, queued: 0, slotCapacity: 2, source: "engine", requestPhases: {}, slots: [] },
      })),
      activeRequests: [],
    };
    streamSnapshots(idleSnapshot);
    const view = renderDashboard();
    const idleZone = await screen.findByTestId("dashboard-sessions-zone");
    expect(screen.queryByTestId("dashboard-requests-zone")).not.toBeInTheDocument();
    expect(within(idleZone).getAllByText("0 in progress")).toHaveLength(2);
    expect(within(idleZone).queryByText(/queued/)).not.toBeInTheDocument();
    expect(within(idleZone).queryByTestId("dashboard-session-activity")).not.toBeInTheDocument();
    expect(within(idleZone).queryByRole("progressbar")).not.toBeInTheDocument();
    view.unmount();

    const busySnapshot: DashboardSnapshot = {
      ...base,
      sessions: [
        {
          ...base.sessions[0]!,
          activeRequests: 4,
          queue: {
            running: 2,
            queued: 2,
            slotCapacity: 2,
            source: "engine",
            requestPhases: { prefill: 1, decoding: 1 },
            slots: [
              {
                slotId: 0,
                taskId: 10,
                phase: "prefill",
                promptTokensProcessed: 2048,
                promptTokensTotal: 4096,
                promptTokensCached: 512,
                decodedTokens: 0,
                maxTokens: 256,
              },
              {
                slotId: 1,
                taskId: 11,
                phase: "decoding",
                decodedTokens: 64,
                maxTokens: 128,
              },
            ],
          },
        },
        {
          ...base.sessions[1]!,
          activeRequests: 2,
          queue: {
            running: 2,
            queued: 3,
            slotCapacity: 4,
            source: "engine",
            requestPhases: {},
            slots: [],
          },
        },
        {
          ...base.sessions[1]!,
          id: "open-worker",
          name: "Open Worker",
          model: "Open-Worker.gguf",
          provider: "llama.cpp",
          activeRequests: 1,
          queue: {
            running: 1,
            queued: 0,
            slotCapacity: 1,
            source: "engine",
            requestPhases: { decoding: 1 },
            slots: [{ slotId: 0, phase: "decoding", decodedTokens: 64, maxTokens: null }],
          },
        },
      ],
      activeRequests: [
        {
          id: "req-a",
          sessionId: "default",
          model: "Synthetic-Main.gguf",
          source: "chat",
          endpoint: "chat",
          phase: "prefill",
          startedAtMs: 1_699_999_999_000,
          elapsedMs: 800,
        },
        {
          id: "req-b",
          sessionId: "default",
          model: "Synthetic-Main.gguf",
          source: "api",
          endpoint: "/v1/chat/completions",
          phase: "decoding",
          startedAtMs: 1_699_999_998_000,
          elapsedMs: 1500,
          decodedTokens: 64,
          maxTokens: 128,
          liveTps: 42.5,
        },
        {
          id: "req-q1",
          sessionId: "default",
          model: "Synthetic-Main.gguf",
          source: "api",
          endpoint: "/v1/chat/completions",
          phase: "queued",
          startedAtMs: 1_699_999_999_500,
          elapsedMs: 500,
        },
        {
          id: "req-open",
          sessionId: "open-worker",
          model: "Open-Worker.gguf",
          source: "chat",
          endpoint: "chat",
          phase: "decoding",
          startedAtMs: 1_699_999_997_000,
          elapsedMs: 2000,
          decodedTokens: 64,
          maxTokens: null,
        },
      ],
    };
    streamSnapshots(busySnapshot);
    renderDashboard();

    expect(screen.queryByTestId("dashboard-requests-zone")).not.toBeInTheDocument();
    const sessionsZone = await screen.findByTestId("dashboard-sessions-zone");
    expect(within(sessionsZone).queryByText(/Prefill|Decode/)).toBeNull();

    const llamaRow = await within(sessionsZone).findByRole("button", { name: /Synthetic-Main\.gguf/ });
    expect(within(llamaRow).getByText("2/2 in progress")).toBeVisible();
    expect(within(llamaRow).getByText("2 queued")).toBeVisible();
    expect(within(llamaRow).getByText("#1")).toBeVisible();
    expect(within(llamaRow).getByText("Prompt 50% · 2,048 / 4,096 tok")).toBeVisible();
    expect(within(llamaRow).getByText("#2")).toBeVisible();
    expect(within(llamaRow).getByText("Generating · 64 / 128 tok · 42.5 tok/s")).toBeVisible();
    const llamaBars = within(llamaRow).getAllByRole("progressbar", { name: "Request progress" });
    expect(llamaBars).toHaveLength(1);
    expect(llamaBars[0]).toHaveAttribute("value", "50");

    const vllmRow = within(sessionsZone).getByRole("button", { name: /Synthetic-Coder\.gguf/ });
    expect(within(vllmRow).getByText("2/4 in progress")).toBeVisible();
    expect(within(vllmRow).getByText("3 queued")).toBeVisible();
    expect(within(vllmRow).queryByRole("progressbar")).not.toBeInTheDocument();

    const openRow = within(sessionsZone).getByRole("button", { name: /Open-Worker\.gguf/ });
    expect(within(openRow).getByText("1/1 in progress")).toBeVisible();
    expect(within(openRow).queryByText("0 queued")).not.toBeInTheDocument();
    expect(within(openRow).getByText("Generating · 64 tok")).toBeVisible();
    expect(within(openRow).queryByRole("progressbar")).not.toBeInTheDocument();
  });
});
