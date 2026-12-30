import { describe, expect, it } from "vitest";
import type { DashboardSnapshot, GpuTelemetry, SessionTelemetry } from "@/shared/api/telemetry";
import {
  buildModelThroughputRows,
  chartWindow,
  formatClockTime,
  formatCpuFrequency,
  formatDurationMs,
  formatGibPair,
  formatMemorySize,
  formatPercent,
  formatRamSpec,
  formatRamSpeed,
  formatTokenCount,
  formatTps,
  formatTpsTick,
  formatUptime,
  gpuHistorySeries,
  hasVramCardMemory,
  memoryUsageChart,
  readableRuntimeId,
  normalizeModelKey,
  pickActiveGpuKey,
  pickDefaultSessionId,
  resolveGpuKey,
  sessionDisplayState,
} from "./dashboardFormat";

function session(overrides: Partial<SessionTelemetry> = {}): SessionTelemetry {
  return {
    id: "default",
    name: "Default",
    state: "running",
    provider: "llama.cpp",
    runtimeId: "vulkan",
    model: "Synthetic-Model-7B.gguf",
    url: "http://127.0.0.1:8080/v1",
    pid: 1234,
    activeRequests: 0,
    uptimeSeconds: 125,
    idleSeconds: 5,
    rssBytes: 2 * 1024 ** 3,
    throughput: {
      livePpTps: 1200,
      liveTgTps: 60,
      lastPpTps: 1100,
      lastTgTps: 58,
      avgPpTps: 1000,
      avgTgTps: 50,
      completedRequests: 4,
      totalPromptTokens: 400,
      totalDecodeTokens: 160,
    },
    error: null,
    ...overrides,
  };
}

describe("dashboard formatting helpers", () => {
  it("formats throughput rates, percentages, and uptimes", () => {
    expect(formatTps(null)).toBe("—");
    expect(formatTps(0)).toBe("—");
    expect(formatTps(48.64)).toBe("48.6");
    expect(formatTps(142.3)).toBe("142");
    expect(formatTps(1842.2)).toBe("1,842");

    expect(formatTpsTick(0)).toBe("0");
    expect(formatTpsTick(50)).toBe("50");
    expect(formatTpsTick(100)).toBe("100");
    expect(formatTpsTick(12.5)).toBe("12.5");
    expect(formatTpsTick(1500)).toBe("1.5k");
    expect(formatTpsTick(3000)).toBe("3k");

    expect(formatPercent(undefined)).toBe("—");
    expect(formatPercent(76.44)).toBe("76.4%");
    expect(formatPercent(110, 0)).toBe("100%");

    expect(formatUptime(null)).toBe("—");
    expect(formatUptime(65)).toBe("01:05");
    expect(formatUptime(3723)).toBe("01:02:03");

    expect(formatClockTime(0)).toBe("—");
    expect(formatClockTime(new Date(2026, 0, 1, 9, 5, 7, 450).getTime())).toBe("09:05:07.4");

    expect(formatTokenCount(null)).toBe("—");
    expect(formatTokenCount(0)).toBe("0");
    expect(formatTokenCount(512)).toBe("512");
    expect(formatTokenCount(1_240)).toBe("1.2k");
    expect(formatTokenCount(16_000)).toBe("16k");
    expect(formatTokenCount(1_250_000)).toBe("1.3M");

    expect(formatDurationMs(null)).toBe("—");
    expect(formatDurationMs(0)).toBe("—");
    expect(formatDurationMs(320)).toBe("320ms");
    expect(formatDurationMs(1250)).toBe("1.25s");
    expect(formatDurationMs(12_400)).toBe("12.4s");

    expect(normalizeModelKey(null)).toBeNull();
    expect(normalizeModelKey("  C:/models/Qwen3-32B-Q4.gguf  ")).toBe("Qwen3-32B-Q4.gguf");

    expect(formatCpuFrequency(null)).toBeNull();
    expect(formatCpuFrequency(0)).toBeNull();
    expect(formatCpuFrequency(800)).toBe("800 MHz");
    expect(formatCpuFrequency(4650)).toBe("4.65 GHz");

    expect(formatRamSpeed(null)).toBeNull();
    expect(formatRamSpeed(0)).toBeNull();
    expect(formatRamSpeed(5600)).toBe("5600 MT/s");

    expect(formatRamSpec({ ramType: "DDR5", ramSpeedMts: 5600, ramUnified: false })).toBe(
      "DDR5 · 5600 MT/s",
    );
    expect(formatRamSpec({ ramType: null, ramSpeedMts: 4800 })).toBe("4800 MT/s");
    // Unified memory is named by the card title; only its type stays here.
    expect(formatRamSpec({ ramType: "LPDDR5", ramSpeedMts: null, ramUnified: true })).toBe("LPDDR5");
    expect(formatRamSpec({ ramType: null, ramSpeedMts: null, ramUnified: true })).toBeNull();
    expect(formatRamSpec({ ramType: null, ramSpeedMts: null, ramUnified: false })).toBeNull();
  });

  it("places samples by time on a fixed window and drops older ones", () => {
    const points = [
      { timestampMs: 1_000 },
      { timestampMs: 50_000 },
      { timestampMs: 110_000 },
      { timestampMs: 170_000 },
    ];
    expect(chartWindow(points, 170_000)).toEqual({
      points: [{ timestampMs: 50_000 }, { timestampMs: 110_000 }, { timestampMs: 170_000 }],
      xFractions: [0, 0.5, 1],
    });
    expect(chartWindow(points, null).xFractions).toEqual([0, 0.5, 1]);
    expect(chartWindow([], null)).toEqual({ points: [], xFractions: [] });
  });

  it("calls a ready session inferring only while it has requests in flight", () => {
    expect(sessionDisplayState({ state: "running", activeRequests: 0 })).toBe("loaded");
    expect(sessionDisplayState({ state: "running", activeRequests: 2 })).toBe("inferring");
    expect(sessionDisplayState({ state: "starting", activeRequests: 1 })).toBe("starting");
    expect(sessionDisplayState({ state: "stopped", activeRequests: 0 })).toBe("stopped");
  });

  it("drops digest parts of runtime ids and keeps readable ones", () => {
    expect(readableRuntimeId("a".repeat(64))).toBeNull();
    expect(readableRuntimeId("0123456789ABCDEF0123456789abcdef")).toBeNull();
    expect(readableRuntimeId(`external-${"0123456789abcdef".repeat(3)}`)).toBeNull();
    expect(readableRuntimeId("connection-0123456789abcdef")).toBeNull();
    expect(readableRuntimeId("managed-0-31-0-metal-0123456789ab")).toBe("managed-0-31-0-metal");
    expect(readableRuntimeId("b10636-cuda")).toBe("b10636-cuda");
    expect(readableRuntimeId("managed-0-31-0")).toBe("managed-0-31-0");
    expect(readableRuntimeId("vulkan")).toBe("vulkan");
    expect(readableRuntimeId("deadbeef")).toBe("deadbeef");
    expect(readableRuntimeId(null)).toBeNull();
    expect(readableRuntimeId("")).toBeNull();
  });

  it("formats binary GiB pairs and aggregates per-model throughput rows and history", () => {
    const gib = 1024 ** 3;
    expect(formatGibPair(18.4 * gib, 24 * gib)).toEqual({
      used: "18.4",
      total: "24.0",
      percent: (18.4 / 24) * 100,
    });
    expect(formatGibPair(null, 16 * gib)).toEqual({ used: "—", total: "16.0", percent: null });
    expect(formatGibPair(17 * gib, 16 * gib).percent).toBeNull();

    const s1 = session({
      id: "default",
      model: "C:/models/Synthetic-Model-7B.gguf",
      activeRequests: 1,
      rssBytes: 2 * gib,
    });
    const s2 = session({
      id: "extra-1",
      model: "Idle-Model.gguf",
      state: "stopped",
      rssBytes: null,
      throughput: {
        livePpTps: null,
        liveTgTps: null,
        lastPpTps: null,
        lastTgTps: null,
        avgPpTps: null,
        avgTgTps: null,
        completedRequests: 0,
        totalPromptTokens: 0,
        totalDecodeTokens: 0,
      },
    });
    // A session loading a new model still carries the figures of the model it
    // replaced; neither its model nor those figures belong in the table yet.
    const loading = session({
      id: "extra-2",
      model: "Loading-Model.gguf",
      state: "starting",
      url: null,
      pid: null,
      throughput: {
        livePpTps: null,
        liveTgTps: null,
        lastPpTps: 300,
        lastTgTps: 25,
        avgPpTps: 300,
        avgTgTps: 25,
        completedRequests: 7,
        totalPromptTokens: 700,
        totalDecodeTokens: 70,
      },
    });

    const snapshot: DashboardSnapshot = {
      timestampMs: 1000,
      api: { running: true, url: "http://127.0.0.1:8080/v1", port: 8080 },
      system: {
        cpuPercent: 18,
        cpuName: "Synthetic CPU",
        logicalCores: 16,
        ramUsedBytes: 16 * gib,
        ramTotalBytes: 64 * gib,
        ramPercent: 25,
        gpus: [],
        history: [],
      },
      throughput: {
        livePpTps: 1500,
        liveTgTps: 85,
        lastPpTps: 1500,
        lastTgTps: 85,
        avgPpTps: 900,
        avgTgTps: 45,
        completedRequests: 5,
        totalPromptTokens: 464,
        totalDecodeTokens: 176,
      },
      modelThroughput: [
        {
          model: "Historical-32B.gguf",
          throughput: {
            livePpTps: null,
            liveTgTps: null,
            lastPpTps: 300,
            lastTgTps: 25,
            avgPpTps: 300,
            avgTgTps: 25,
            lastTtftMs: 420,
            avgTtftMs: 420,
            completedRequests: 1,
            totalPromptTokens: 64,
            totalDecodeTokens: 16,
          },
          lastPpEstimated: true,
          lastActivityMs: 200,
        },
        {
          model: "Synthetic-Model-7B.gguf",
          throughput: {
            livePpTps: 1200,
            liveTgTps: 60,
            lastPpTps: 1100,
            lastTgTps: 58,
            avgPpTps: 1000,
            avgTgTps: 50,
            lastTtftMs: 120,
            avgTtftMs: 120,
            completedRequests: 4,
            totalPromptTokens: 400,
            totalDecodeTokens: 160,
          },
          lastPpEstimated: false,
          lastActivityMs: 100,
        },
      ],
      throughputHistory: [
        {
          seq: 1,
          timestampMs: 100,
          sessionId: "default",
          model: "Synthetic-Model-7B.gguf",
          source: "chat",
          ppTps: 1000,
          tgTps: 50,
        },
        {
          seq: 2,
          timestampMs: 200,
          sessionId: "extra-1",
          model: "Historical-32B.gguf",
          source: "api",
          ppTps: 300,
          ppEstimated: true,
          tgTps: 25,
        },
      ],
      sessions: [s1, s2, loading],
      events: [],
    };

    const rows = buildModelThroughputRows(snapshot);
    expect(rows.map((r) => r.model)).toEqual([
      "Synthetic-Model-7B.gguf",
      "Historical-32B.gguf",
    ]);
    expect(rows[0]).toMatchObject({ loaded: true, inferring: true, activeRequests: 1 });
    expect(rows[1]).toMatchObject({ loaded: false, lastPpEstimated: true });

    // A model reloading into a session keeps its history row, not yet marked loaded.
    const reloading = buildModelThroughputRows({
      ...snapshot,
      sessions: [s1, { ...loading, model: "Historical-32B.gguf" }],
    });
    expect(reloading.find((r) => r.model === "Historical-32B.gguf")).toMatchObject({
      loaded: false,
      throughput: { completedRequests: 1 },
    });

    // A crashed or failed session adds no row, even under a name its speeds were not recorded with.
    for (const state of ["crashed", "failed"]) {
      const ended = buildModelThroughputRows({
        ...snapshot,
        sessions: [{ ...s1, state, model: "Synthetic-Model-7B" }],
      });
      expect(ended.map((r) => [r.model, r.loaded])).toEqual([
        ["Historical-32B.gguf", false],
        ["Synthetic-Model-7B.gguf", false],
      ]);
    }

    // Legacy / partial snapshots without `modelThroughput` still derive per-model stats.
    const { modelThroughput: _omitted, ...legacySnapshot } = snapshot;
    const derivedRows = buildModelThroughputRows(legacySnapshot);
    expect(derivedRows.map((r) => r.model)).toEqual([
      "Synthetic-Model-7B.gguf",
      "Historical-32B.gguf",
    ]);
    expect(derivedRows[1]!.throughput.avgTgTps).toBe(25);
    expect(derivedRows[1]!.lastPpEstimated).toBe(true);

    expect(pickDefaultSessionId([s2, s1], null)).toBe("default");
    expect(pickDefaultSessionId([s2, s1], "extra-1")).toBe("extra-1");
    expect(pickDefaultSessionId([s2], "missing")).toBe("extra-1");
  });
});

describe("dashboard GPU selection", () => {
  const GIB = 1024 ** 3;
  function gpu(key: string, overrides: Partial<GpuTelemetry> = {}): GpuTelemetry {
    return {
      deviceKey: key,
      index: 0,
      name: `Synthetic GPU ${key}`,
      vendor: "amd",
      localMemoryKind: "dedicated",
      ...overrides,
    };
  }

  it("follows the GPU holding the most memory of its kind, then the busiest, then the first", () => {
    expect(pickActiveGpuKey([])).toBeNull();
    expect(pickActiveGpuKey([gpu("a")])).toBe("a");
    expect(
      pickActiveGpuKey([gpu("a", { localUsedBytes: 2 * GIB }), gpu("b", { localUsedBytes: 9 * GIB })]),
    ).toBe("b");
    // A shared-memory GPU is weighed by its shared usage, not its local size.
    expect(
      pickActiveGpuKey([
        gpu("dgpu", { localUsedBytes: 2 * GIB, sharedUsedBytes: 20 * GIB }),
        gpu("igpu", { localMemoryKind: "none", sharedUsedBytes: 3 * GIB }),
      ]),
    ).toBe("igpu");
    expect(
      pickActiveGpuKey([gpu("a", { utilizationPercent: 3 }), gpu("b", { utilizationPercent: 40 })]),
    ).toBe("b");
    expect(pickActiveGpuKey([gpu("a"), gpu("b")])).toBe("a");
  });

  it("keeps a chosen GPU only while it is still listed", () => {
    const gpus = [gpu("a", { localUsedBytes: GIB }), gpu("b", { localUsedBytes: 4 * GIB })];
    expect(resolveGpuKey(gpus, null)).toBe("b");
    expect(resolveGpuKey(gpus, "a")).toBe("a");
    expect(resolveGpuKey(gpus, "gone")).toBe("b");
  });

  it("charts dedicated VRAM and reservations of at least 1 GiB as VRAM", () => {
    expect(hasVramCardMemory(gpu("a", { localTotalBytes: 8 * GIB }))).toBe(true);
    expect(hasVramCardMemory(gpu("a"))).toBe(false);
    expect(
      hasVramCardMemory(gpu("a", { localMemoryKind: "reserved", localTotalBytes: GIB })),
    ).toBe(true);
    expect(
      hasVramCardMemory(gpu("a", { localMemoryKind: "reserved", localTotalBytes: 512 * 1024 ** 2 })),
    ).toBe(false);
    expect(
      hasVramCardMemory(gpu("a", { localMemoryKind: "unknown", localTotalBytes: 32 * GIB })),
    ).toBe(false);
    expect(hasVramCardMemory(gpu("a", { localMemoryKind: "reported", localTotalBytes: 32 * GIB }))).toBe(true);
    expect(hasVramCardMemory(gpu("a", { localMemoryKind: "reported", localTotalBytes: GIB / 2 }))).toBe(false);
    expect(hasVramCardMemory(gpu("a", { localMemoryKind: "none" }))).toBe(false);
  });

  it("formats memory sizes in MiB below 1 GiB", () => {
    expect(formatMemorySize(null)).toBeNull();
    expect(formatMemorySize(0)).toBe("0.00 GiB");
    expect(formatMemorySize(512 * 1024 ** 2)).toBe("512 MiB");
    expect(formatMemorySize(32 * GIB)).toBe("32.0 GiB");
  });

  it("charts one GPU by device key and leaves gaps where a sample misses it", () => {
    const history = [
      {
        timestampMs: 1,
        gpuUtilizationPercent: 30,
        gpus: [
          { deviceKey: "a", localUsedBytes: 2 * GIB, localTotalBytes: 8 * GIB, utilizationPercent: 10 },
          { deviceKey: "b", localUsedBytes: 4 * GIB, localTotalBytes: 8 * GIB, sharedUsedBytes: GIB, utilizationPercent: 50 },
        ],
      },
      {
        timestampMs: 2,
        gpuUtilizationPercent: 20,
        gpus: [
          { deviceKey: "a", localUsedBytes: 0, localTotalBytes: 8 * GIB, sharedUsedBytes: 0, utilizationPercent: 0 },
          { deviceKey: "b", localUsedBytes: 9 * GIB, localTotalBytes: 8 * GIB },
        ],
      },
    ];
    expect(gpuHistorySeries(history, "b")).toEqual({
      localBytes: [4 * GIB, null],
      utilization: [50, null],
    });
    expect(gpuHistorySeries(history, "a")).toEqual({
      localBytes: [2 * GIB, 0],
      utilization: [10, 0],
    });
    expect(gpuHistorySeries(history, null)).toEqual({
      localBytes: [null, null],
      utilization: [null, null],
    });
  });

  it("scales a memory chart in GiB when only usage readings are available", () => {
    expect(memoryUsageChart([2 * GIB, 3 * GIB, 0, null])).toEqual({
      values: [2, 3, 0, null],
      yMax: 4,
      maxLabel: "4 GiB",
      midLabel: "2 GiB",
      minLabel: "0",
    });
    expect(memoryUsageChart([null]).yMax).toBe(1);
  });

  it("uses the reported dedicated capacity as the GiB ceiling at every load", () => {
    const capacity = 32 * GIB - 5 * 1024 ** 2;
    expect(memoryUsageChart([GIB, 8 * GIB, 33 * GIB, null], capacity)).toEqual({
      values: [1, 8, null, null],
      yMax: capacity / GIB,
      maxLabel: "32 GiB",
      midLabel: "16 GiB",
      minLabel: "0",
    });
  });
});
