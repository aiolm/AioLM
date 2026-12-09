import { describe, expect, it } from "vitest";
import type { DashboardStreamFrame, TerminalLine } from "../../shared/api/telemetry";
import {
  applyStreamFrame,
  buildStreamCursor,
  clearThroughputState,
  emptyStreamState,
  RESOURCE_HISTORY_LIMIT,
  STREAM_EVENT_LIMIT,
  THROUGHPUT_HISTORY_LIMIT,
  visibleTerminalLines,
} from "./dashboardStream";

function line(seq: number, text: string): TerminalLine {
  return { seq, timestampMs: 1_700_000_000_000 + seq, stream: "stdout", text };
}

function resourcePoint(seq: number) {
  return { seq, timestampMs: 1_700_000_000_000 + seq * 1000, cpuPercent: seq };
}

function frame(overrides: Partial<DashboardStreamFrame> = {}): DashboardStreamFrame {
  return {
    timestampMs: 1_700_000_000_000,
    api: { running: false, url: null, port: 8080 },
    system: { cpuName: "Synthetic CPU", logicalCores: 8, gpus: [] },
    resourceHistory: { epoch: 10, lastSeq: 0, reset: false, points: [] },
    throughput: { completedRequests: 0, totalPromptTokens: 0, totalDecodeTokens: 0 },
    throughputHistory: { epoch: 20, lastSeq: 0, reset: false, points: [] },
    sessions: [],
    events: { epoch: 30, lastSeq: 0, reset: false, entries: [] },
    terminal: null,
    ...overrides,
  };
}

describe("dashboard stream reducer", () => {
  it("appends deltas, replaces on reset, and caps chart history", () => {
    let state = applyStreamFrame(
      emptyStreamState(),
      frame({
        resourceHistory: { epoch: 10, lastSeq: 2, reset: true, points: [resourcePoint(1), resourcePoint(2)] },
      }),
    );
    expect(state.snapshot?.system.history.map((point) => point.seq)).toEqual([1, 2]);
    expect(state.cursors.resources).toEqual({ epoch: 10, seq: 2 });

    state = applyStreamFrame(
      state,
      frame({ resourceHistory: { epoch: 10, lastSeq: 3, reset: false, points: [resourcePoint(3)] } }),
    );
    expect(state.snapshot?.system.history.map((point) => point.seq)).toEqual([1, 2, 3]);

    const many = Array.from({ length: RESOURCE_HISTORY_LIMIT + 5 }, (_, index) => resourcePoint(index + 4));
    state = applyStreamFrame(
      state,
      frame({ resourceHistory: { epoch: 10, lastSeq: 128, reset: false, points: many } }),
    );
    expect(state.snapshot?.system.history).toHaveLength(RESOURCE_HISTORY_LIMIT);
    expect(state.snapshot?.system.history.at(-1)?.seq).toBe(128);

    state = applyStreamFrame(
      state,
      frame({ resourceHistory: { epoch: 11, lastSeq: 1, reset: true, points: [resourcePoint(1)] } }),
    );
    expect(state.snapshot?.system.history.map((point) => point.seq)).toEqual([1]);
    expect(state.cursors.resources).toEqual({ epoch: 11, seq: 1 });
  });

  it("keeps the newest events and resyncs after a clear", () => {
    const event = (seq: number) => ({
      seq,
      timestampMs: seq,
      level: "info",
      category: "app",
      message: `event ${seq}`,
    });
    let state = applyStreamFrame(
      emptyStreamState(),
      frame({
        events: {
          epoch: 30,
          lastSeq: STREAM_EVENT_LIMIT,
          reset: true,
          entries: Array.from({ length: STREAM_EVENT_LIMIT }, (_, index) => event(index + 1)),
        },
      }),
    );
    state = applyStreamFrame(
      state,
      frame({ events: { epoch: 30, lastSeq: STREAM_EVENT_LIMIT + 1, reset: false, entries: [event(STREAM_EVENT_LIMIT + 1)] } }),
    );
    expect(state.events).toHaveLength(STREAM_EVENT_LIMIT);
    expect(state.events[0]?.seq).toBe(2);
    expect(state.snapshot?.events).toBe(state.events);

    state = applyStreamFrame(state, frame({ events: { epoch: 31, lastSeq: 101, reset: true, entries: [] } }));
    expect(state.events).toEqual([]);
    expect(state.cursors.events).toEqual({ epoch: 31, seq: 101 });
  });

  it("shows pending partial lines after committed ones without advancing the terminal cursor", () => {
    let state = applyStreamFrame(
      emptyStreamState(),
      frame({
        terminal: {
          sessionId: "default",
          epoch: 40,
          lastSeq: 1,
          reset: true,
          lines: [line(1, "ready")],
          pending: [line(2, "loading 10%")],
        },
      }),
    );
    expect(visibleTerminalLines(state).map((entry) => entry.text)).toEqual(["ready", "loading 10%"]);
    expect(buildStreamCursor(state, "default").terminal).toEqual({ epoch: 40, seq: 1 });

    state = applyStreamFrame(
      state,
      frame({
        terminal: {
          sessionId: "default",
          epoch: 40,
          lastSeq: 2,
          reset: false,
          lines: [line(2, "loading 10% done")],
          pending: [],
        },
      }),
    );
    expect(visibleTerminalLines(state).map((entry) => entry.text)).toEqual(["ready", "loading 10% done"]);

    // A frame without a terminal keeps the current terminal state.
    const unchanged = applyStreamFrame(state, frame());
    expect(unchanged.terminalLines).toBe(state.terminalLines);
  });

  it("drops the terminal cursor when following another session and replaces its lines", () => {
    const state = applyStreamFrame(
      emptyStreamState(),
      frame({
        terminal: { sessionId: "default", epoch: 40, lastSeq: 1, reset: true, lines: [line(1, "a")], pending: [] },
      }),
    );
    const cursor = buildStreamCursor(state, "extra-1");
    expect(cursor.terminalSessionId).toBe("extra-1");
    expect(cursor.terminal).toBeUndefined();
    expect(cursor.events).toEqual({ epoch: 30, seq: 0 });

    const switched = applyStreamFrame(
      state,
      frame({
        terminal: { sessionId: "extra-1", epoch: 50, lastSeq: 3, reset: false, lines: [line(3, "b")], pending: [] },
      }),
    );
    expect(switched.terminalSessionId).toBe("extra-1");
    expect(switched.terminalLines.map((entry) => entry.text)).toEqual(["b"]);
  });

  it("forwards modelThroughput and caps throughputHistory at THROUGHPUT_HISTORY_LIMIT", () => {
    const points = Array.from({ length: THROUGHPUT_HISTORY_LIMIT + 10 }, (_, idx) => ({
      seq: idx + 1,
      timestampMs: 1_700_000_000_000 + idx * 1000,
      sessionId: "default",
      model: "Main.gguf",
      source: "chat",
      ppTps: 500 + idx,
      tgTps: 40 + idx,
    }));
    const modelThroughput = [
      {
        model: "Main.gguf",
        throughput: {
          avgPpTps: 525,
          avgTgTps: 65,
          completedRequests: THROUGHPUT_HISTORY_LIMIT + 10,
          totalPromptTokens: 1000,
          totalDecodeTokens: 500,
        },
        lastPpEstimated: false,
        lastActivityMs: 1_700_000_050_000,
      },
    ];
    const state = applyStreamFrame(
      emptyStreamState(),
      frame({
        modelThroughput,
        throughputHistory: { epoch: 20, lastSeq: points.length, reset: true, points },
      }),
    );
    expect(state.snapshot?.modelThroughput).toEqual(modelThroughput);
    expect(state.snapshot?.throughputHistory).toHaveLength(THROUGHPUT_HISTORY_LIMIT);
    expect(state.snapshot?.throughputHistory[0]?.seq).toBe(11);
  });

  it("clears completed speeds on a throughput reset but keeps live rates and other cursors", () => {
    const stats = {
      livePpTps: 900,
      liveTgTps: 30,
      lastPpTps: 800,
      lastTgTps: 25,
      avgPpTps: 700,
      avgTgTps: 20,
      lastTtftMs: 300,
      avgTtftMs: 280,
      completedRequests: 5,
      totalPromptTokens: 4096,
      totalDecodeTokens: 512,
    };
    const idle = { ...stats, livePpTps: null, liveTgTps: null };
    const state = applyStreamFrame(
      emptyStreamState(),
      frame({
        throughput: stats,
        modelThroughput: [
          { model: "Live-Model.gguf", throughput: stats, lastPpEstimated: true, lastActivityMs: 5 },
          { model: "Idle-Model.gguf", throughput: idle, lastActivityMs: 4 },
        ],
        throughputHistory: {
          epoch: 20,
          lastSeq: 1,
          reset: true,
          points: [{ seq: 1, timestampMs: 1, sessionId: "default", source: "chat", tgTps: 25 }],
        },
        sessions: [
          {
            id: "default",
            name: "Default",
            state: "running",
            activeRequests: 1,
            idleSeconds: 0,
            throughput: stats,
          },
        ],
      }),
    );

    const cleared = clearThroughputState(state);
    expect(cleared.snapshot?.throughput).toMatchObject({
      livePpTps: 900,
      liveTgTps: 30,
      avgPpTps: null,
      lastTgTps: null,
      completedRequests: 0,
      totalPromptTokens: 0,
    });
    expect(cleared.snapshot?.modelThroughput?.map((row) => row.model)).toEqual(["Live-Model.gguf"]);
    expect(cleared.snapshot?.modelThroughput?.[0]).toMatchObject({
      lastPpEstimated: false,
      lastActivityMs: null,
      throughput: { liveTgTps: 30, avgTgTps: null, completedRequests: 0 },
    });
    expect(cleared.snapshot?.throughputHistory).toEqual([]);
    expect(cleared.snapshot?.sessions[0]?.throughput).toMatchObject({
      liveTgTps: 30,
      avgTgTps: null,
      completedRequests: 0,
    });
    // The next request resyncs throughput only.
    const cursor = buildStreamCursor(cleared, "default");
    expect(cursor.throughput).toBeUndefined();
    expect(cursor.resources).toEqual(state.cursors.resources);
    expect(cursor.events).toEqual(state.cursors.events);
  });
});
