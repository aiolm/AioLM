import type {
  DashboardSnapshot,
  DashboardStreamCursor,
  DashboardStreamFrame,
  HistoryDelta,
  StreamCursor,
  TelemetryEvent,
  TerminalLine,
  ThroughputStats,
} from "@/shared/api/telemetry";

/** Chart windows match the backend's bounded rings (120 samples each). */
export const RESOURCE_HISTORY_LIMIT = 120;
/** Completed requests kept for the speed charts; matches the backend's history. */
export const THROUGHPUT_HISTORY_LIMIT = 50;
export const STREAM_EVENT_LIMIT = 100;
export const STREAM_TERMINAL_LINES_LIMIT = 300;

/**
 * Everything the Dashboard has accumulated from `dashboard_stream` frames,
 * plus the cursors to send with the next request so the backend only returns
 * what changed since.
 */
export interface DashboardStreamState {
  snapshot: DashboardSnapshot | null;
  events: TelemetryEvent[];
  terminalSessionId: string | null;
  /** Committed terminal lines (newline-terminated). */
  terminalLines: TerminalLine[];
  /** In-flight partial lines, replaced on every frame. */
  terminalPending: TerminalLine[];
  cursors: {
    resources?: StreamCursor;
    throughput?: StreamCursor;
    events?: StreamCursor;
    terminal?: StreamCursor;
  };
}

export function emptyStreamState(): DashboardStreamState {
  return {
    snapshot: null,
    events: [],
    terminalSessionId: null,
    terminalLines: [],
    terminalPending: [],
    cursors: {},
  };
}

function tail<T>(items: T[], limit: number): T[] {
  return items.length > limit ? items.slice(items.length - limit) : items;
}

function mergeDelta<T>(held: readonly T[], delta: HistoryDelta<T>, limit: number): T[] {
  if (delta.reset) return tail([...delta.points], limit);
  if (delta.points.length === 0) return held as T[];
  return tail([...held, ...delta.points], limit);
}

function cursorOf(delta: { epoch: number; lastSeq: number }): StreamCursor {
  return { epoch: delta.epoch, seq: delta.lastSeq };
}

/** Cursor for the next request. Switching the followed terminal session drops its cursor. */
export function buildStreamCursor(
  state: DashboardStreamState,
  terminalSessionId: string,
): DashboardStreamCursor {
  const cursor: DashboardStreamCursor = {
    eventLimit: STREAM_EVENT_LIMIT,
    terminalSessionId,
    terminalLimit: STREAM_TERMINAL_LINES_LIMIT,
  };
  if (state.cursors.resources) cursor.resources = state.cursors.resources;
  if (state.cursors.throughput) cursor.throughput = state.cursors.throughput;
  if (state.cursors.events) cursor.events = state.cursors.events;
  if (state.cursors.terminal && state.terminalSessionId === terminalSessionId) {
    cursor.terminal = state.cursors.terminal;
  }
  return cursor;
}

/** Fold one stream frame into the accumulated state (pure; returns a new object). */
export function applyStreamFrame(
  state: DashboardStreamState,
  frame: DashboardStreamFrame,
): DashboardStreamState {
  const resourceHistory = mergeDelta(
    state.snapshot?.system.history ?? [],
    frame.resourceHistory,
    RESOURCE_HISTORY_LIMIT,
  );
  const throughputHistory = mergeDelta(
    state.snapshot?.throughputHistory ?? [],
    frame.throughputHistory,
    THROUGHPUT_HISTORY_LIMIT,
  );
  const events = frame.events.reset
    ? tail([...frame.events.entries], STREAM_EVENT_LIMIT)
    : frame.events.entries.length > 0
      ? tail([...state.events, ...frame.events.entries], STREAM_EVENT_LIMIT)
      : state.events;

  let terminalSessionId = state.terminalSessionId;
  let terminalLines = state.terminalLines;
  let terminalPending = state.terminalPending;
  let terminalCursor = state.cursors.terminal;
  const terminal = frame.terminal;
  if (terminal) {
    const sameSession = terminal.sessionId === state.terminalSessionId;
    if (terminal.reset || !sameSession) {
      terminalLines = tail([...terminal.lines], STREAM_TERMINAL_LINES_LIMIT);
    } else if (terminal.lines.length > 0) {
      terminalLines = tail([...terminalLines, ...terminal.lines], STREAM_TERMINAL_LINES_LIMIT);
    }
    terminalPending = terminal.pending;
    terminalSessionId = terminal.sessionId;
    terminalCursor = cursorOf(terminal);
  }

  return {
    snapshot: {
      timestampMs: frame.timestampMs,
      api: frame.api,
      system: { ...frame.system, history: resourceHistory },
      throughput: frame.throughput,
      ...(frame.modelThroughput ? { modelThroughput: frame.modelThroughput } : {}),
      throughputHistory,
      sessions: frame.sessions,
      events,
      ...(frame.activeRequests !== undefined ? { activeRequests: frame.activeRequests } : {}),
    },
    events,
    terminalSessionId,
    terminalLines,
    terminalPending,
    cursors: {
      resources: cursorOf(frame.resourceHistory),
      throughput: cursorOf(frame.throughputHistory),
      events: cursorOf(frame.events),
      terminal: terminalCursor,
    },
  };
}

function clearedThroughput(stats: ThroughputStats): ThroughputStats {
  return {
    livePpTps: stats.livePpTps ?? null,
    liveTgTps: stats.liveTgTps ?? null,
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
}

function hasLiveRate(stats: ThroughputStats): boolean {
  return (stats.livePpTps ?? 0) > 0 || (stats.liveTgTps ?? 0) > 0;
}

/**
 * Mirror a backend throughput reset locally: completed-request speeds, counters
 * and history go, live rates of requests still streaming stay. The throughput
 * cursor is dropped so the next frame resyncs to the backend's new history epoch.
 */
export function clearThroughputState(state: DashboardStreamState): DashboardStreamState {
  const cursors = { ...state.cursors };
  delete cursors.throughput;
  const snapshot = state.snapshot;
  if (!snapshot) return { ...state, cursors };
  return {
    ...state,
    snapshot: {
      ...snapshot,
      throughput: clearedThroughput(snapshot.throughput),
      ...(snapshot.modelThroughput
        ? {
            modelThroughput: snapshot.modelThroughput
              .filter((entry) => hasLiveRate(entry.throughput))
              .map((entry) => ({
                ...entry,
                throughput: clearedThroughput(entry.throughput),
                lastPpEstimated: false,
                lastActivityMs: null,
              })),
          }
        : {}),
      throughputHistory: [],
      sessions: snapshot.sessions.map((session) => ({
        ...session,
        throughput: clearedThroughput(session.throughput),
      })),
    },
    cursors,
  };
}

/** Committed lines followed by the in-flight partial lines, capped for display. */
export function visibleTerminalLines(state: DashboardStreamState): TerminalLine[] {
  if (state.terminalPending.length === 0) return state.terminalLines;
  return tail([...state.terminalLines, ...state.terminalPending], STREAM_TERMINAL_LINES_LIMIT);
}
