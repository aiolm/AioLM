import { describe, expect, it } from "vitest";
import type { DashboardSnapshot, SessionTelemetry } from "../../shared/api/telemetry";
import {
  filterThroughputHistory,
  formatClockTime,
  formatDeltaPercent,
  formatGibPair,
  formatPercent,
  formatTps,
  formatUptime,
  pickDefaultSessionId,
  selectScopedThroughput,
  sumSessionRss,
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
  });

  it("formats binary GiB pairs, sums RSS, and filters scoped telemetry", () => {
    const gib = 1024 ** 3;
    expect(formatGibPair(18.4 * gib, 24 * gib)).toEqual({
      used: "18.4",
      total: "24.0",
      percent: (18.4 / 24) * 100,
    });
    expect(formatGibPair(null, 16 * gib)).toEqual({ used: "—", total: "16.0", percent: null });

    const s1 = session({ id: "default", rssBytes: 2 * gib });
    const s2 = session({
      id: "extra-1",
      state: "stopped",
      rssBytes: null,
      throughput: {
        livePpTps: null,
        liveTgTps: null,
        lastPpTps: 300,
        lastTgTps: 25,
        avgPpTps: 300,
        avgTgTps: 25,
        completedRequests: 1,
        totalPromptTokens: 64,
        totalDecodeTokens: 16,
      },
    });
    expect(sumSessionRss([s1, s2])).toBe(2 * gib);
    expect(sumSessionRss([s2])).toBeNull();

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
      throughputHistory: [
        { timestampMs: 1, sessionId: "default", source: "chat", phase: "complete", ppTps: 1000, tgTps: 50 },
        { timestampMs: 2, sessionId: "extra-1", source: "api", phase: "complete", ppTps: 300, tgTps: 25 },
      ],
      sessions: [s1, s2],
      events: [],
    };

    expect(selectScopedThroughput(snapshot, "selected", s1)).toBe(s1.throughput);
    expect(selectScopedThroughput(snapshot, "all", s1)).toBe(snapshot.throughput);
    expect(filterThroughputHistory(snapshot.throughputHistory, "selected", "default")).toHaveLength(1);
    expect(filterThroughputHistory(snapshot.throughputHistory, "all", "default")).toHaveLength(2);
    expect(pickDefaultSessionId([s2, s1], null)).toBe("default");
    expect(pickDefaultSessionId([s2, s1], "extra-1")).toBe("extra-1");
    expect(pickDefaultSessionId([s2], "missing")).toBe("extra-1");
  });
});
