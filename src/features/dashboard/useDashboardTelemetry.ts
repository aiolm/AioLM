import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as api from "../../shared/api/index";
import { errorMessage } from "../../shared/api/errors";
import type { AppStore } from "../../shared/state/store";
import { pickDefaultSessionId } from "./dashboardFormat";

const POLL_INTERVAL_MS = 1000;
const TERMINAL_LINES_LIMIT = 300;

export interface UseDashboardTelemetryOptions {
  active: boolean;
  store: AppStore;
  onOpenModels: () => void;
  onOpenDefaultSettings: () => void;
  onOpenSessionSettings: (sessionId: string) => void;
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
  const [pollError, setPollError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [terminalSessionOverride, setTerminalSessionOverride] = useState<string | null>(null);
  const [consolePaused, setConsolePaused] = useState(false);
  const [busySessionId, setBusySessionId] = useState<string | null>(null);
  const [unloadingAll, setUnloadingAll] = useState(false);

  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const activeRef = useRef(active);
  activeRef.current = active;
  const pausedRef = useRef(consolePaused);
  pausedRef.current = consolePaused;

  const sessions = useMemo(() => snapshot?.sessions ?? [], [snapshot]);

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

  const fetchCycle = useCallback(async (forceConsoleUpdate = false) => {
    if (!activeRef.current || !api.isNativeRuntimeAvailable()) return;
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    const requestedSessionId = terminalSessionIdRef.current || "default";
    try {
      const [nextSnapshot, nextLines] = await Promise.all([
        api.dashboardSnapshot("refresh"),
        api
          .telemetryTerminalLines(requestedSessionId, { limit: TERMINAL_LINES_LIMIT })
          .catch(() => [] as api.TerminalLine[]),
      ]);
      if (!mountedRef.current || !activeRef.current) return;
      setSnapshot(nextSnapshot);
      setPollError(null);

      setSelectedSessionId((current) => pickDefaultSessionId(nextSnapshot.sessions, current));

      const effectiveTerminalId = pickDefaultSessionId(
        nextSnapshot.sessions,
        terminalSessionIdRef.current,
      );
      let finalLines = nextLines;
      if (effectiveTerminalId && effectiveTerminalId !== requestedSessionId) {
        finalLines = await api
          .telemetryTerminalLines(effectiveTerminalId, { limit: TERMINAL_LINES_LIMIT })
          .catch(() => nextLines);
        if (!mountedRef.current || !activeRef.current) return;
      }

      if (forceConsoleUpdate || !pausedRef.current) {
        setDisplayedEvents(nextSnapshot.events);
        setTerminalLines(finalLines);
      }
    } catch (cause) {
      if (!mountedRef.current || !activeRef.current) return;
      setPollError(errorMessage(cause));
    } finally {
      inFlightRef.current = false;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!active || !api.isNativeRuntimeAvailable()) return undefined;

    const tick = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      void fetchCycle(false);
    };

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
  }, [active, fetchCycle]);

  const selectTerminalSession = useCallback(
    (sessionId: string) => {
      setTerminalSessionOverride(sessionId);
      terminalSessionIdRef.current = sessionId;
      if (!activeRef.current || !api.isNativeRuntimeAvailable()) return;
      void api
        .telemetryTerminalLines(sessionId, { limit: TERMINAL_LINES_LIMIT })
        .then((lines) => {
          if (mountedRef.current && terminalSessionIdRef.current === sessionId) {
            setTerminalLines(lines);
          }
        })
        .catch(() => undefined);
    },
    [],
  );

  const selectSession = useCallback(
    (sessionId: string) => {
      setSelectedSessionId(sessionId);
      setTerminalSessionOverride(null);
      terminalSessionIdRef.current = sessionId;
      if (!activeRef.current || !api.isNativeRuntimeAvailable()) return;
      void api
        .telemetryTerminalLines(sessionId, { limit: TERMINAL_LINES_LIMIT })
        .then((lines) => {
          if (mountedRef.current && terminalSessionIdRef.current === sessionId) {
            setTerminalLines(lines);
          }
        })
        .catch(() => undefined);
    },
    [],
  );

  const toggleConsolePaused = useCallback(() => {
    setConsolePaused((prev) => {
      const next = !prev;
      pausedRef.current = next;
      if (!next) {
        void fetchCycle(true);
      }
      return next;
    });
  }, [fetchCycle]);

  const refreshNow = useCallback(() => {
    void fetchCycle(true);
  }, [fetchCycle]);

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
        await store.refreshStatus().catch(() => undefined);
        await fetchCycle(false);
      } catch (cause) {
        if (mountedRef.current) setActionError(errorMessage(cause));
      } finally {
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
          await store.stop();
        } else {
          await api.sessionStop(sessionId);
        }
        await store.refreshStatus().catch(() => undefined);
        await fetchCycle(false);
      } catch (cause) {
        if (mountedRef.current) setActionError(errorMessage(cause));
      } finally {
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
          session.id === "default" ? store.stop() : api.sessionStop(session.id),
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
        setTerminalLines([]);
      }
    } catch (cause) {
      if (mountedRef.current) setActionError(errorMessage(cause));
    }
  }, []);

  return {
    snapshot,
    sessions,
    selectedSession,
    selectedSessionId: resolvedSelectedSessionId,
    terminalSessionId: resolvedTerminalSessionId,
    displayedEvents,
    terminalLines,
    pollError,
    actionError,
    clearActionError: () => setActionError(null),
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
