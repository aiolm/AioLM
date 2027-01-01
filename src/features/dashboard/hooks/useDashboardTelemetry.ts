import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as api from "@/shared/api/index";
import { watchWindowMinimized } from "@/shared/api/desktop";
import { errorMessage } from "@/shared/api/errors";
import type { AppStore } from "@/shared/state/store";
import { pickDefaultSessionId } from "../lib/dashboardFormat";
import {
  applyStreamFrame,
  buildStreamCursor,
  clearThroughputState,
  emptyStreamState,
  visibleTerminalLines,
  type DashboardStreamState,
} from "../lib/dashboardStream";

const POLL_INTERVAL_MS = 1000;
const NO_LINES: api.TerminalLine[] = [];

export interface UseDashboardTelemetryOptions {
  active: boolean;
  store: AppStore;
}

/** Tracks whether the native window is minimized; stays `false` outside the desktop app. */
function useWindowMinimized(enabled: boolean): boolean {
  const [minimized, setMinimized] = useState(false);
  useEffect(() => {
    if (!enabled || !api.isNativeRuntimeAvailable()) return undefined;
    let live = true;
    let stop: (() => void) | undefined;
    watchWindowMinimized((value) => {
      if (live) setMinimized(value);
    }).then(
      (unlisten) => {
        if (live) stop = unlisten;
        else unlisten();
      },
      () => undefined,
    );
    return () => {
      live = false;
      stop?.();
    };
  }, [enabled]);
  return enabled && minimized;
}

export function useDashboardTelemetry({ active, store }: UseDashboardTelemetryOptions) {
  const [snapshot, setSnapshot] = useState<api.DashboardSnapshot | null>(null);
  const [displayedEvents, setDisplayedEvents] = useState<api.TelemetryEvent[]>([]);
  // Output keeps the session it came from: after another session is chosen, the
  // old lines stay until its first frame and must not pass for the new one's.
  const [terminalOutput, setTerminalOutput] = useState<{ sessionId: string | null; lines: api.TerminalLine[] }>({ sessionId: null, lines: [] });
  const [pollErrorState, setPollErrorState] = useState<{
    message: string;
    dismissed: boolean;
  } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [terminalSessionOverride, setTerminalSessionOverride] = useState<string | null>(null);
  const [resettingThroughput, setResettingThroughput] = useState(false);

  // The status panel stays on screen across pages, so the stream runs while the
  // window is open. A minimized or hidden window samples no sensors.
  const minimized = useWindowMinimized(active);
  const streaming = active && !minimized;

  const streamRef = useRef<DashboardStreamState>(emptyStreamState());
  const inFlightRef = useRef(false);
  const rerunRef = useRef(false);
  const mountedRef = useRef(true);
  const streamingRef = useRef(streaming);
  streamingRef.current = streaming;

  const savedSessions = store.cfg?.sessions;
  const sessions = useMemo(() => {
    const raw = snapshot?.sessions ?? [];
    if (!savedSessions?.length || raw.length === 0) return raw;
    const savedNames = new Map(
      savedSessions.map((definition) => [definition.id, definition.name?.trim() ?? ""]),
    );
    return raw.map((session) => {
      if (session.id === "default") return session;
      const savedName = savedNames.get(session.id);
      return savedName && savedName !== session.name ? { ...session, name: savedName } : session;
    });
  }, [savedSessions, snapshot]);

  const resolvedSelectedSessionId = useMemo(
    () => pickDefaultSessionId(sessions, selectedSessionId),
    [sessions, selectedSessionId],
  );

  const resolvedTerminalSessionId = useMemo(() => {
    if (
      terminalSessionOverride &&
      sessions.some((session) => session.id === terminalSessionOverride)
    ) {
      return terminalSessionOverride;
    }
    return resolvedSelectedSessionId ?? "default";
  }, [sessions, terminalSessionOverride, resolvedSelectedSessionId]);

  const terminalSessionIdRef = useRef(resolvedTerminalSessionId);
  terminalSessionIdRef.current = resolvedTerminalSessionId;

  const publishConsole = useCallback((state: DashboardStreamState) => {
    setDisplayedEvents(state.events);
    setTerminalOutput({ sessionId: state.terminalSessionId, lines: visibleTerminalLines(state) });
  }, []);

  /**
   * Request one incremental frame. Overlapping requests are coalesced into a
   * single follow-up so a session switch is never lost behind a slow frame.
   */
  const fetchCycle = useCallback(async (): Promise<void> => {
    if (!streamingRef.current || !api.isNativeRuntimeAvailable()) return;
    if (inFlightRef.current) {
      rerunRef.current = true;
      return;
    }
    inFlightRef.current = true;
    const requestedSessionId = terminalSessionIdRef.current || "default";
    let followUp = false;
    try {
      const frame = await api.dashboardStream(
        buildStreamCursor(streamRef.current, requestedSessionId),
      );
      if (!mountedRef.current) return;
      const next = applyStreamFrame(streamRef.current, frame);
      streamRef.current = next;
      if (!streamingRef.current) return;
      setSnapshot(next.snapshot);
      setPollErrorState((current) => (current === null ? current : null));
      setSelectedSessionId((current) => pickDefaultSessionId(frame.sessions, current));
      publishConsole(next);

      // The followed terminal depends on which sessions exist; once the
      // first frame reveals an active session, follow it right away.
      const effectiveTerminalId = pickDefaultSessionId(
        frame.sessions,
        terminalSessionIdRef.current,
      );
      if (effectiveTerminalId && effectiveTerminalId !== requestedSessionId) {
        terminalSessionIdRef.current = effectiveTerminalId;
        followUp = true;
      }
    } catch (cause) {
      if (!mountedRef.current || !streamingRef.current) return;
      const message = errorMessage(cause);
      setPollErrorState((current) =>
        current && current.message === message ? current : { message, dismissed: false },
      );
    } finally {
      inFlightRef.current = false;
      const queued = rerunRef.current;
      rerunRef.current = false;
      if (mountedRef.current && (queued || followUp)) {
        void fetchCycle();
      }
    }
  }, [publishConsole]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!streaming || !api.isNativeRuntimeAvailable()) return undefined;

    const tick = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      void fetchCycle();
    };

    // Refresh immediately on (re)activation so returning to the window
    // shows current charts, events and terminal output without waiting.
    tick();
    const timerId = window.setInterval(tick, POLL_INTERVAL_MS);
    const onVisibilityChange = () => {
      if (document.visibilityState !== "hidden") {
        void fetchCycle();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      window.clearInterval(timerId);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [streaming, fetchCycle]);

  const followTerminal = useCallback(
    (sessionId: string) => {
      terminalSessionIdRef.current = sessionId;
      void fetchCycle();
    },
    [fetchCycle],
  );

  const selectTerminalSession = useCallback(
    (sessionId: string) => {
      setTerminalSessionOverride(sessionId);
      followTerminal(sessionId);
    },
    [followTerminal],
  );

  const refreshNow = useCallback(() => {
    setPollErrorState((current) =>
      current?.dismissed ? { ...current, dismissed: false } : current,
    );
    void fetchCycle();
  }, [fetchCycle]);

  const clearPollError = useCallback(() => {
    setPollErrorState((current) => (current ? { ...current, dismissed: true } : null));
  }, []);

  const clearActionError = useCallback(() => setActionError(null), []);

  const clearEvents = useCallback(async () => {
    setActionError(null);
    try {
      await api.telemetryClearEvents();
      if (!mountedRef.current) return;
      // The backend starts a new event epoch, so the next frame resyncs to empty.
      streamRef.current = { ...streamRef.current, events: [] };
      setDisplayedEvents([]);
      setSnapshot((current) => (current ? { ...current, events: [] } : current));
    } catch (cause) {
      if (mountedRef.current) setActionError(errorMessage(cause));
    }
  }, []);

  const resetThroughput = useCallback(async () => {
    setActionError(null);
    setResettingThroughput(true);
    try {
      await api.telemetryResetThroughput();
      if (!mountedRef.current) return;
      const next = clearThroughputState(streamRef.current);
      streamRef.current = next;
      setSnapshot(next.snapshot);
      // A frame already in flight may predate the reset; the follow-up frame
      // this queues resyncs to the backend's new throughput history.
      await fetchCycle();
    } catch (cause) {
      if (mountedRef.current) setActionError(errorMessage(cause));
    } finally {
      if (mountedRef.current) setResettingThroughput(false);
    }
  }, [fetchCycle]);

  const clearTerminal = useCallback(async () => {
    const targetId = terminalSessionIdRef.current || "default";
    setActionError(null);
    try {
      await api.telemetryClearTerminal(targetId);
      if (mountedRef.current && streamRef.current.terminalSessionId === targetId) {
        streamRef.current = { ...streamRef.current, terminalLines: [], terminalPending: [] };
        setTerminalOutput({ sessionId: targetId, lines: [] });
      }
    } catch (cause) {
      if (mountedRef.current) setActionError(errorMessage(cause));
    }
  }, []);

  const terminalMatches = terminalOutput.sessionId === resolvedTerminalSessionId;
  const pollError = pollErrorState && !pollErrorState.dismissed ? pollErrorState.message : null;

  return {
    snapshot,
    sessions,
    terminalSessionId: resolvedTerminalSessionId,
    displayedEvents,
    terminalLines: terminalMatches ? terminalOutput.lines : NO_LINES,
    /** The chosen session's output has not arrived yet. */
    terminalLoading: !terminalMatches && terminalOutput.sessionId !== null,
    /** The latest read failed, so every reading is from an earlier moment. */
    stale: pollErrorState !== null,
    pollError,
    clearPollError,
    actionError,
    clearActionError,
    selectTerminalSession,
    clearEvents,
    clearTerminal,
    resettingThroughput,
    resetThroughput,
    refreshNow,
  };
}
