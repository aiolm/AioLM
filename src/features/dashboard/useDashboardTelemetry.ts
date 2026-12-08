import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as api from "../../shared/api/index";
import { watchWindowMinimized } from "../../shared/api/desktop";
import { errorMessage } from "../../shared/api/errors";
import type { AppStore } from "../../shared/state/store";
import { pickDefaultSessionId } from "./dashboardFormat";
import {
  applyStreamFrame,
  buildStreamCursor,
  emptyStreamState,
  visibleTerminalLines,
  type DashboardStreamState,
} from "./dashboardStream";

const POLL_INTERVAL_MS = 1000;

export interface UseDashboardTelemetryOptions {
  active: boolean;
  store: AppStore;
  onOpenModels: () => void;
  onOpenDefaultSettings: () => void;
  onOpenSessionSettings: (sessionId: string) => void;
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

export function useDashboardTelemetry({
  active,
  store,
  onOpenModels,
  onOpenDefaultSettings,
  onOpenSessionSettings,
}: UseDashboardTelemetryOptions) {
  const [snapshot, setSnapshot] = useState<api.DashboardSnapshot | null>(null);
  const [displayedEvents, setDisplayedEvents] = useState<api.TelemetryEvent[]>([]);
  const [terminalLines, setTerminalLines] = useState<api.TerminalLine[]>([]);
  const [pollErrorState, setPollErrorState] = useState<{
    message: string;
    dismissed: boolean;
  } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [terminalSessionOverride, setTerminalSessionOverride] = useState<string | null>(null);
  const [consolePaused, setConsolePaused] = useState(false);
  const [busySessionId, setBusySessionId] = useState<string | null>(null);
  const [unloadingAll, setUnloadingAll] = useState(false);

  // The stream only runs while the Dashboard tab is shown and the window is
  // neither minimized nor hidden, so no sensors are sampled in the background.
  const minimized = useWindowMinimized(active);
  const streaming = active && !minimized;

  const streamRef = useRef<DashboardStreamState>(emptyStreamState());
  const inFlightRef = useRef(false);
  const rerunRef = useRef<{ force: boolean } | null>(null);
  const mountedRef = useRef(true);
  const streamingRef = useRef(streaming);
  streamingRef.current = streaming;
  const pausedRef = useRef(consolePaused);
  pausedRef.current = consolePaused;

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

  const selectedSession = useMemo(
    () => sessions.find((session) => session.id === resolvedSelectedSessionId),
    [sessions, resolvedSelectedSessionId],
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
    setTerminalLines(visibleTerminalLines(state));
  }, []);

  /**
   * Request one incremental frame. Overlapping requests are coalesced into a
   * single follow-up so a session switch is never lost behind a slow frame.
   */
  const fetchCycle = useCallback(
    async (forceConsoleUpdate = false): Promise<void> => {
      if (!streamingRef.current || !api.isNativeRuntimeAvailable()) return;
      if (inFlightRef.current) {
        rerunRef.current = { force: forceConsoleUpdate || (rerunRef.current?.force ?? false) };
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

        if (forceConsoleUpdate || !pausedRef.current) {
          publishConsole(next);
        }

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
        rerunRef.current = null;
        if (mountedRef.current && (queued || followUp)) {
          void fetchCycle(queued?.force ?? followUp);
        }
      }
    },
    [publishConsole],
  );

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
      void fetchCycle(false);
    };

    // Refresh immediately on (re)activation so returning to the Dashboard
    // shows current charts, events and terminal output without waiting.
    tick();
    const timerId = window.setInterval(tick, POLL_INTERVAL_MS);
    const onVisibilityChange = () => {
      if (document.visibilityState !== "hidden") {
        void fetchCycle(false);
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
      void fetchCycle(true);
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

  const selectSession = useCallback(
    (sessionId: string) => {
      setSelectedSessionId(sessionId);
      setTerminalSessionOverride(null);
      followTerminal(sessionId);
    },
    [followTerminal],
  );

  const toggleConsolePaused = useCallback(() => {
    setConsolePaused((prev) => {
      const next = !prev;
      pausedRef.current = next;
      if (!next) {
        // Show everything accumulated while paused, then catch up.
        publishConsole(streamRef.current);
        void fetchCycle(true);
      }
      return next;
    });
  }, [fetchCycle, publishConsole]);

  const refreshNow = useCallback(() => {
    setPollErrorState((current) =>
      current?.dismissed ? { ...current, dismissed: false } : current,
    );
    void fetchCycle(true);
  }, [fetchCycle]);

  const clearPollError = useCallback(() => {
    setPollErrorState((current) => (current ? { ...current, dismissed: true } : null));
  }, []);

  const clearActionError = useCallback(() => setActionError(null), []);

  const openSessionSettings = useCallback(
    (sessionId: string) => {
      if (sessionId === "default") {
        onOpenDefaultSettings();
      } else {
        onOpenSessionSettings(sessionId);
      }
    },
    [onOpenDefaultSettings, onOpenSessionSettings],
  );

  const startSession = useCallback(
    async (sessionId: string) => {
      setActionError(null);
      if (sessionId !== "default") {
        onOpenSessionSettings(sessionId);
        return;
      }
      const cfg = store.getConfig();
      if (!cfg?.active_model?.trim()) {
        onOpenModels();
        return;
      }
      setBusySessionId(sessionId);
      try {
        await store.start();
      } catch {
        // The store publishes default-session launch errors to the header activity center.
      } finally {
        await store.refreshStatus().catch(() => undefined);
        await fetchCycle(false);
        if (mountedRef.current) setBusySessionId(null);
      }
    },
    [store, onOpenModels, onOpenSessionSettings, fetchCycle],
  );

  const stopSession = useCallback(
    async (sessionId: string) => {
      setActionError(null);
      setBusySessionId(sessionId);
      try {
        if (sessionId === "default") {
          try {
            await store.stop();
          } catch {
            // The store publishes default-session stop errors to the header activity center.
          }
        } else {
          await api.sessionStop(sessionId);
        }
      } catch (cause) {
        if (mountedRef.current) setActionError(errorMessage(cause));
      } finally {
        await store.refreshStatus().catch(() => undefined);
        await fetchCycle(false);
        if (mountedRef.current) setBusySessionId(null);
      }
    },
    [store, fetchCycle],
  );

  const unloadAll = useCallback(async () => {
    const activeSessions = sessions.filter(
      (session) => session.state === "running" || session.state === "starting",
    );
    if (activeSessions.length === 0) return;
    setActionError(null);
    setUnloadingAll(true);
    try {
      const results = await Promise.allSettled(
        activeSessions.map((session) =>
          session.id === "default"
            ? store.stop().catch(() => undefined)
            : api.sessionStop(session.id),
        ),
      );
      const firstRejected = results.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (firstRejected && mountedRef.current) {
        setActionError(errorMessage(firstRejected.reason));
      }
      await store.refreshStatus().catch(() => undefined);
      await fetchCycle(false);
    } finally {
      if (mountedRef.current) setUnloadingAll(false);
    }
  }, [sessions, store, fetchCycle]);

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

  const clearTerminal = useCallback(async () => {
    const targetId = terminalSessionIdRef.current || "default";
    setActionError(null);
    try {
      await api.telemetryClearTerminal(targetId);
      if (mountedRef.current) {
        streamRef.current = { ...streamRef.current, terminalLines: [], terminalPending: [] };
        setTerminalLines([]);
      }
    } catch (cause) {
      if (mountedRef.current) setActionError(errorMessage(cause));
    }
  }, []);

  const pollError = pollErrorState && !pollErrorState.dismissed ? pollErrorState.message : null;

  return {
    snapshot,
    sessions,
    selectedSession,
    selectedSessionId: resolvedSelectedSessionId,
    terminalSessionId: resolvedTerminalSessionId,
    displayedEvents,
    terminalLines,
    pollError,
    clearPollError,
    actionError,
    clearActionError,
    consolePaused,
    toggleConsolePaused,
    busySessionId,
    unloadingAll,
    selectSession,
    selectTerminalSession,
    openSessionSettings,
    startSession,
    stopSession,
    unloadAll,
    clearEvents,
    clearTerminal,
    refreshNow,
  };
}
