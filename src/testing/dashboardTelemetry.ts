// Synthetic dashboard telemetry shared by the Dashboard and Logs view tests.
import type {
  DashboardSnapshot,
  DashboardStreamCursor,
  DashboardStreamFrame,
  TerminalLine,
} from "@/shared/api/telemetry";

export const GIB = 1024 ** 3;

/** The synthetic snapshot's single GPU. */
export const SYNTHETIC_GPU_KEY = "luid:00000000_0000a001";

export function buildHistoryPoints(count: number, gpuNull = false) {
  return Array.from({ length: count }, (_, idx) => ({
    timestampMs: 1_699_999_990_000 + idx * 1000,
    cpuPercent: 18 + idx * 2,
    ramUsedBytes: (22 + idx) * GIB,
    ramTotalBytes: 64 * GIB,
    gpuUtilizationPercent: gpuNull ? null : 45 + idx * 5,
    gpuTemperatureC: gpuNull ? null : 58 + idx,
    gpuPowerWatts: gpuNull ? null : 180 + idx * 10,
    gpus: [
      {
        deviceKey: SYNTHETIC_GPU_KEY,
        localUsedBytes: gpuNull ? null : (10 + idx) * GIB,
        localTotalBytes: 24 * GIB,
        sharedUsedBytes: gpuNull ? null : GIB,
        utilizationPercent: gpuNull ? null : 45 + idx * 5,
      },
    ],
  }));
}

export function buildSyntheticSnapshot(): DashboardSnapshot {
  return {
    timestampMs: 1_700_000_000_000,
    api: {
      running: true,
      url: "http://127.0.0.1:8080/v1",
      port: 8080,
    },
    system: {
      cpuPercent: 24,
      cpuFrequencyMhz: 4650,
      cpuName: "Synthetic CPU",
      logicalCores: 16,
      physicalCores: 8,
      ramUsedBytes: 24 * GIB,
      ramTotalBytes: 64 * GIB,
      ramPercent: 37.5,
      ramType: "DDR5",
      ramSpeedMts: 5600,
      gpus: [
        {
          deviceKey: SYNTHETIC_GPU_KEY,
          index: 0,
          name: "Synthetic GPU 24G",
          vendor: "amd",
          localMemoryKind: "dedicated",
          localUsedBytes: 12 * GIB,
          localTotalBytes: 24 * GIB,
          sharedUsedBytes: GIB,
          sharedLimitBytes: 32 * GIB,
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
      lastTtftMs: 280,
      avgTtftMs: 260,
      completedRequests: 12,
      totalPromptTokens: 2048,
      totalDecodeTokens: 512,
    },
    modelThroughput: [
      {
        model: "Synthetic-Main.gguf",
        throughput: {
          livePpTps: 1200,
          liveTgTps: 45,
          lastPpTps: 1200,
          lastTgTps: 45,
          avgPpTps: 1000,
          avgTgTps: 40,
          lastTtftMs: 320,
          avgTtftMs: 300,
          completedRequests: 8,
          totalPromptTokens: 1024,
          totalDecodeTokens: 256,
        },
        lastPpEstimated: false,
        lastActivityMs: 1_699_999_995_000,
      },
      {
        model: "Synthetic-Coder.gguf",
        throughput: {
          livePpTps: 642,
          liveTgTps: 27.4,
          lastPpTps: 642,
          lastTgTps: 27.4,
          avgPpTps: 500,
          avgTgTps: 20,
          lastTtftMs: 280,
          avgTtftMs: 260,
          completedRequests: 4,
          totalPromptTokens: 1024,
          totalDecodeTokens: 256,
        },
        lastPpEstimated: true,
        lastActivityMs: 1_700_000_000_000,
      },
    ],
    throughputHistory: [
      {
        seq: 1,
        timestampMs: 1_699_999_995_000,
        sessionId: "default",
        model: "Synthetic-Main.gguf",
        source: "chat",
        contextTokens: 4_096,
        promptTokens: 1_024,
        decodeTokens: 256,
        ppTps: 1200,
        ppEstimated: false,
        tgTps: 45,
        ttftMs: 320,
      },
      {
        seq: 2,
        timestampMs: 1_700_000_000_000,
        sessionId: "extra-1",
        model: "Synthetic-Coder.gguf",
        source: "api",
        contextTokens: 16_000,
        promptTokens: 16_000,
        decodeTokens: 128,
        ppTps: 1842,
        ppEstimated: true,
        tgTps: 72.4,
        ttftMs: 280,
      },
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
          lastTtftMs: 320,
          avgTtftMs: 300,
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
          lastTtftMs: 280,
          avgTtftMs: 260,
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

export const terminalLinesBySession: Record<string, TerminalLine[]> = {
  default: [
    { seq: 1, timestampMs: 1_699_999_995_000, stream: "stderr", text: "ggml_vulkan: initialized" },
    { seq: 2, timestampMs: 1_699_999_996_000, stream: "stdout", text: "listening on 127.0.0.1:8081" },
  ],
  "extra-1": [
    { seq: 1, timestampMs: 1_700_000_000_000, stream: "stdout", text: "coder worker ready on :8082" },
  ],
};

/** A full-resync stream frame carrying the snapshot's state and the followed session's terminal. */
export function frameFromSnapshot(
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
    ...(snapshot.modelThroughput ? { modelThroughput: snapshot.modelThroughput } : {}),
    throughputHistory: {
      epoch: 1,
      lastSeq: snapshot.throughputHistory.length,
      reset: true,
      points: snapshot.throughputHistory,
    },
    sessions: snapshot.sessions,
    events: { epoch: 1, lastSeq: snapshot.events.length, reset: true, entries: snapshot.events },
    ...(snapshot.activeRequests ? { activeRequests: snapshot.activeRequests } : {}),
    terminal: sessionId
      ? { sessionId, epoch: 1, lastSeq: lines.length, reset: true, lines, pending: [] }
      : null,
  };
}
