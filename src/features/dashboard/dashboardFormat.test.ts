import { describe, expect, it } from "vitest";
import type { DashboardSnapshot, GpuTelemetry, SessionTelemetry } from "../../shared/api/telemetry";
import {
  buildModelThroughputRows,
  chartWindow,
  formatClockTime,
  formatCpuFrequency,
  formatDeltaPercent,
  formatDurationMs,
  formatGibPair,
  formatPercent,
  formatRamSpec,
  formatRamSpeed,
  formatTokenCount,
  formatTps,
  formatTpsTick,
  formatUptime,
  gpuHistorySeries,
  readableRuntimeId,
  normalizeModelKey,
  pickActiveGpuIndex,
  pickDefaultSessionId,
  resolveGpuIndex,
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
  it("formats throughput rates, percentages, deltas, and uptimes", () => {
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

    expect(formatDeltaPercent(null, 50)).toBeNull();
    expect(formatDeltaPercent(120, 100)).toEqual({ text: "+20.0%", tone: "positive" });
    expect(formatDeltaPercent(45, 50)).toEqual({ text: "-10.0%", tone: "negative" });
    expect(formatDeltaPercent(50.1, 50)).toEqual({ text: "+0.2%", tone: "neutral" });
    expect(formatDeltaPercent(50, 50)).toEqual({ text: "0.0%", tone: "neutral" });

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

    expect(
      formatRamSpec({ ramType: "DDR5", ramSpeedMts: 5600, ramUnified: false }, "Unified memory"),
    ).toBe("DDR5 · 5600 MT/s");
    expect(
      formatRamSpec({ ramType: null, ramSpeedMts: 4800 }, "Unified memory"),
    ).toBe("4800 MT/s");
    expect(
      formatRamSpec({ ramType: "LPDDR5", ramSpeedMts: null, ramUnified: true }, "Unified memory"),
    ).toBe("Unified memory · LPDDR5");
    expect(
      formatRamSpec({ ramType: null, ramSpeedMts: null, ramUnified: true }, "Unified memory"),
    ).toBe("Unified memory");
    expect(
      formatRamSpec({ ramType: null, ramSpeedMts: null, ramUnified: false }, "Unified memory"),
    ).toBeNull();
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
      sessions: [s1, s2],
      events: [],
    };

    const rows = buildModelThroughputRows(snapshot);
    expect(rows.map((r) => r.model)).toEqual([
      "Synthetic-Model-7B.gguf",
      "Historical-32B.gguf",
      "Idle-Model.gguf",
    ]);
    expect(rows[0]).toMatchObject({ loaded: true, inferring: true, activeRequests: 1 });
    expect(rows[1]).toMatchObject({ loaded: false, lastPpEstimated: true });
    expect(rows[2]).toMatchObject({ loaded: false, throughput: { completedRequests: 0 } });

    // Legacy / partial snapshots without `modelThroughput` still derive per-model stats.
    const { modelThroughput: _omitted, ...legacySnapshot } = snapshot;
    const derivedRows = buildModelThroughputRows(legacySnapshot);
    expect(derivedRows.map((r) => r.model)).toEqual([
      "Synthetic-Model-7B.gguf",
      "Historical-32B.gguf",
      "Idle-Model.gguf",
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
  function gpu(index: number, overrides: Partial<GpuTelemetry> = {}): GpuTelemetry {
    return { index, name: `Synthetic GPU ${index}`, vendor: "amd", ...overrides };
  }

  it("follows the GPU holding the most VRAM, then the busiest, then the first", () => {
    expect(pickActiveGpuIndex([])).toBeNull();
    expect(pickActiveGpuIndex([gpu(0)])).toBe(0);
    expect(
      pickActiveGpuIndex([gpu(0, { vramUsedBytes: 2 * GIB }), gpu(1, { vramUsedBytes: 9 * GIB })]),
    ).toBe(1);
    expect(
      pickActiveGpuIndex([gpu(0, { utilizationPercent: 3 }), gpu(1, { utilizationPercent: 40 })]),
    ).toBe(1);
    expect(pickActiveGpuIndex([gpu(0), gpu(1)])).toBe(0);
  });

  it("keeps a chosen GPU only while it is still reported", () => {
    const gpus = [gpu(0, { vramUsedBytes: GIB }), gpu(1, { vramUsedBytes: 4 * GIB })];
    expect(resolveGpuIndex(gpus, null)).toBe(1);
    expect(resolveGpuIndex(gpus, 0)).toBe(0);
    expect(resolveGpuIndex(gpus, 7)).toBe(1);
  });

  it("charts per-GPU values on multi-GPU samples and host totals otherwise", () => {
    const history = [
      {
        timestampMs: 1,
        vramUsedBytes: 6 * GIB,
        vramTotalBytes: 16 * GIB,
        gpuUtilizationPercent: 30,
        gpus: [
          { index: 0, vramUsedBytes: 2 * GIB, vramTotalBytes: 8 * GIB, utilizationPercent: 10 },
          { index: 1, vramUsedBytes: 4 * GIB, vramTotalBytes: 8 * GIB, utilizationPercent: 50 },
        ],
      },
      { timestampMs: 2, vramUsedBytes: 4 * GIB, vramTotalBytes: 8 * GIB, gpuUtilizationPercent: 20 },
    ];
    expect(gpuHistorySeries(history, 1)).toEqual({ vramPercent: [50, 50], utilization: [50, 20] });
    expect(gpuHistorySeries(history, 0)).toEqual({ vramPercent: [25, 50], utilization: [10, 20] });
    expect(gpuHistorySeries(history, null)).toEqual({ vramPercent: [37.5, 50], utilization: [30, 20] });
    expect(gpuHistorySeries([{ timestampMs: 3, vramUsedBytes: GIB }], null)).toEqual({
      vramPercent: [null],
      utilization: [null],
    });
  });
});
