import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as api from "@/shared/api/index";
import { errorMessage } from "@/shared/api/errors";
import { useSessionPolling } from "@/shared/hooks/useSessionPolling";
import { headerSessionsCopy, formatHeaderSessionText } from "../copy/headerSessionsCopy";
import { useI18n } from "@/shared/i18n/i18n";
import { modelDisplayName } from "@/shared/lib/displayPaths";
import { loadedModelPath } from "@/shared/runtime/loadedModel";
import { DEFAULT_SESSION_ID, sessionPort } from "@/shared/runtime/sessionUtils";
import {
  cancelSessionActivity,
  hasPendingSessionActivityRelease,
  sessionHasActivity,
  waitSessionActivityRelease,
} from "@/shared/state/sessionActivity";
import type { AppStore } from "@/shared/state/store";

export type HeaderSessionTone = "neutral" | "success" | "warning" | "danger";

/** One model session as the header and its switcher show it. */
export interface HeaderSession {
  id: string;
  isDefault: boolean;
  /** The saved or reported session name; the default slot has none of its own. */
  name: string;
  state: api.ServerState;
  /** Loaded model while live, otherwise the model the session would load. */
  model: string;
  port: number;
  activeRequests: number;
  runtimeConfig: Partial<api.AppConfig> | null | undefined;
  definition?: api.SessionDefinition;
  /** The polled summary, which describes a live session that was never saved. */
  summary?: api.SessionSummary;
}

const LIVE_STATES: readonly api.ServerState[] = ["running", "starting", "stopping"];
const ERROR_STATES: readonly api.ServerState[] = ["failed", "crashed"];
/** The tray truncates longer labels, which would drop the "and N more" suffix. */
const TRAY_LABEL_LIMIT = 48;

export const isLiveSessionState = (state: api.ServerState) => LIVE_STATES.includes(state);
export const isErrorSessionState = (state: api.ServerState) => ERROR_STATES.includes(state);

type ReportedRuntimeStatus = {
  engine?: api.EngineInfo;
  runtime?: api.SessionSummary["runtime"];
  provider_runtime?: api.SessionSummary["provider_runtime"];
};

/** Prefer the live engine, then the runtime recorded for an accepted load. */
function reportedRuntimeConfig(status: ReportedRuntimeStatus): Partial<api.AppConfig> {
  if (status.engine) {
    return { active_provider: status.engine.provider, active_runtime: status.engine.runtime_id };
  }
  if (status.provider_runtime) {
    return {
      active_provider: status.provider_runtime.provider as api.ProviderId,
      active_runtime: status.provider_runtime.runtime_id,
    };
  }
  if (status.runtime) {
    return {
      active_provider: "llama.cpp",
      active_backend: status.runtime.backend,
      active_build: status.runtime.build,
    };
  }
  return {};
}

/**
 * Merge the default slot (owned by the app store, which also polls it) with the
 * shared summary poll and the saved session definitions. Summaries omit the
 * execution settings, so named sessions take their runtime from the reported
 * engine or accepted load, then their saved definition.
 */
export function buildHeaderSessions(
  status: api.ServerStatus,
  summaries: readonly api.SessionSummary[],
  cfg: api.AppConfig | null | undefined,
): HeaderSession[] {
  const defaultLive = isLiveSessionState(status.state);
  // A failed or crashed slot keeps naming the model it ran, which the saved selection may no longer match.
  const defaultModel = defaultLive ? loadedModelPath(status)
    : (isErrorSessionState(status.state) && status.model) || (cfg?.active_model ?? "");
  const sessions: HeaderSession[] = [{
    id: DEFAULT_SESSION_ID,
    isDefault: true,
    name: "",
    state: status.state,
    model: defaultModel,
    port: sessionPort(status),
    activeRequests: status.active_requests ?? 0,
    runtimeConfig: defaultLive
      ? {
        ...cfg,
        ...status.execution,
        ...reportedRuntimeConfig(status),
      }
      : cfg,
  }];
  const definitions = new Map((cfg?.sessions ?? []).map(definition => [definition.id, definition]));
  const seen = new Set([DEFAULT_SESSION_ID]);
  for (const summary of summaries) {
    if (seen.has(summary.id)) continue;
    seen.add(summary.id);
    const definition = definitions.get(summary.id);
    sessions.push({
      id: summary.id,
      isDefault: false,
      name: definition?.name || summary.name || summary.id,
      state: summary.state,
      model: (isLiveSessionState(summary.state) ? summary.model : "") || definition?.models.primary_model || summary.model || "",
      port: sessionPort(summary),
      activeRequests: summary.active_requests ?? 0,
      runtimeConfig: {
        ...cfg,
        ...definition?.execution,
        ...reportedRuntimeConfig(summary),
      },
      definition,
      summary,
    });
  }
  for (const definition of definitions.values()) {
    if (seen.has(definition.id)) continue;
    seen.add(definition.id);
    sessions.push({
      id: definition.id,
      isDefault: false,
      name: definition.name || definition.id,
      state: "stopped",
      model: definition.models.primary_model,
      port: 0,
      activeRequests: 0,
      runtimeConfig: { ...cfg, ...definition.execution },
      definition,
    });
  }
  return sessions;
}

/**
 * The session the header describes: a live session the user picked, then a
 * live default, then the first live session (so a named session running alone
 * is not hidden behind a stopped default), then the first failure, then default.
 */
export function resolveFocusedSession(sessions: readonly HeaderSession[], pinnedId: string | null): HeaderSession {
  const fallback = sessions.find(session => session.isDefault) ?? sessions[0]!;
  const live = sessions.filter(session => isLiveSessionState(session.state));
  const pinned = pinnedId ? live.find(session => session.id === pinnedId) : undefined;
  if (pinned) return pinned;
  const defaultLive = live.find(session => session.isDefault);
  if (defaultLive) return defaultLive;
  if (live[0]) return live[0];
  return sessions.find(session => isErrorSessionState(session.state)) ?? fallback;
}

const TONE_RANK: Record<HeaderSessionTone, number> = { neutral: 0, success: 1, warning: 2, danger: 3 };

export function sessionStateTone(state: api.ServerState): HeaderSessionTone {
  if (state === "running") return "success";
  if (isErrorSessionState(state)) return "danger";
  if (state === "starting" || state === "stopping") return "warning";
  return "neutral";
}

/** The focused session's tone, raised when another session failed or is changing state. */
export function headerStatusTone(focused: HeaderSession, sessions: readonly HeaderSession[]): HeaderSessionTone {
  let tone = sessionStateTone(focused.state);
  for (const session of sessions) {
    if (session.id === focused.id) continue;
    const other = isErrorSessionState(session.state)
      ? "danger"
      : session.state === "starting" || session.state === "stopping" ? "warning" : "neutral";
    if (TONE_RANK[other] > TONE_RANK[tone]) tone = other;
  }
  return tone;
}

/** Shorten the focused name so the localized "and N more" suffix always fits the tray label. */
export function traySummaryLabel(name: string, extra: number, template: string): string {
  if (extra <= 0) return name;
  const suffixLength = [...formatHeaderSessionText(template, { name: "", count: extra })].length;
  const room = Math.max(1, TRAY_LABEL_LIMIT - suffixLength);
  const characters = [...name];
  const shortened = characters.length > room ? `${characters.slice(0, Math.max(1, room - 1)).join("")}…` : name;
  return formatHeaderSessionText(template, { name: shortened, count: extra });
}

/** The tray mirrors the header: any live session counts as a running model. */
export function headerTrayState(
  defaultState: api.ServerState,
  focused: HeaderSession,
  liveCount: number,
  focusedName: string,
  template: string,
): { state: api.ServerState; name: string | null } {
  if (liveCount === 0 || !isLiveSessionState(focused.state)) return { state: defaultState, name: null };
  const name = traySummaryLabel(focusedName, liveCount - 1, template);
  return { state: focused.state, name: name || null };
}

/** Requests the app cannot cancel itself, such as API clients, keep a session from being unloaded. */
export function sessionStopBlocked(session: HeaderSession): boolean {
  return session.activeRequests > 0 && !sessionHasActivity(session.id);
}

export interface HeaderSessionsOptions {
  store: AppStore;
  /** Poll named sessions only where the native runtime exists. */
  active: boolean;
  startDefault: () => Promise<void>;
  stopDefault: () => Promise<void>;
}

export function useHeaderSessions({ store, active, startDefault, stopDefault }: HeaderSessionsOptions) {
  const { locale, t } = useI18n();
  const copy = headerSessionsCopy[locale];
  const [summaries, setSummaries] = useState<api.SessionSummary[]>([]);
  const [pinnedId, setPinnedId] = useState<string | null>(null);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const busyIdsRef = useRef<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);

  const refresh = useSessionPolling({
    active,
    details: false,
    intervalMs: 3000,
    onData: sessions => setSummaries(sessions),
  });
  // The default start/stop commands do not announce a session change, so the
  // shared poll would lag behind the store's own default status.
  const defaultState = store.status.state;
  useEffect(() => {
    if (active) void refresh();
  }, [active, defaultState, refresh]);

  const sessions = useMemo(() => buildHeaderSessions(store.status, active ? summaries : [], store.cfg), [active, store.cfg, store.status, summaries]);
  const focused = resolveFocusedSession(sessions, pinnedId);
  const liveSessions = sessions.filter(session => isLiveSessionState(session.state));
  const attentionSessions = sessions.filter(session => isLiveSessionState(session.state) || isErrorSessionState(session.state));
  const extraLiveCount = isLiveSessionState(focused.state) ? Math.max(0, liveSessions.length - 1) : 0;
  const tone = headerStatusTone(focused, attentionSessions);

  useEffect(() => {
    // A pick lasts while that session is live; a later load does not regain focus.
    if (pinnedId && !sessions.some(session => session.id === pinnedId && isLiveSessionState(session.state))) setPinnedId(null);
  }, [pinnedId, sessions]);

  const setBusy = useCallback((id: string, busy: boolean) => {
    if (busy) busyIdsRef.current.add(id);
    else busyIdsRef.current.delete(id);
    setBusyIds(current => {
      if (current.has(id) === busy) return current;
      const next = new Set(current);
      if (busy) next.add(id); else next.delete(id);
      return next;
    });
  }, []);

  const label = useCallback((session: HeaderSession) => session.isDefault || !session.name
    ? modelDisplayName(session.model) || copy.defaultTag
    : session.name, [copy.defaultTag]);

  const stopOne = async (session: HeaderSession) => {
    setBusy(session.id, true);
    try {
      if (session.isDefault) {
        await stopDefault();
      } else {
        cancelSessionActivity(session.id);
        if (hasPendingSessionActivityRelease(session.id)) await waitSessionActivityRelease(session.id);
        await api.sessionUnload(session.id);
      }
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(session.id, false);
      if (active) void refresh();
    }
  };

  const stopSession = async (id: string) => {
    const session = sessions.find(item => item.id === id);
    if (!session) return;
    if (sessionStopBlocked(session)) {
      setError(formatHeaderSessionText(copy.stopBlocked, { name: label(session), count: session.activeRequests }));
      return;
    }
    setError(null);
    await stopOne(session);
  };

  const stopAllSessions = async () => {
    const targets = sessions.filter(session => isLiveSessionState(session.state) && session.state !== "stopping");
    if (targets.some(sessionStopBlocked)) {
      setError(copy.stopAllBlocked);
      return;
    }
    setError(null);
    // Named sessions first, so the store-owned default stops last and once.
    for (const session of [...targets.filter(item => !item.isDefault), ...targets.filter(item => item.isDefault)]) {
      await stopOne(session);
    }
  };

  /** Starts a listed session, or a saved session the live list does not include, from its saved definition. */
  const startSession = async (id: string) => {
    if (busyIdsRef.current.has(id)) return;
    const session = sessions.find(item => item.id === id);
    setError(null);
    if (session?.isDefault) {
      setBusy(id, true);
      try { await startDefault(); } finally { setBusy(id, false); }
      return;
    }
    const definition = session?.definition ?? (store.getConfig?.() ?? store.cfg)?.sessions?.find(item => item.id === id);
    if (!definition) return;
    setBusy(id, true);
    try {
      // The session launcher pulls in profile preparation; load it on first use.
      const { loadSession } = await import("@/features/models/lib/sessionLoad");
      const cfg = store.getConfig?.() ?? store.cfg;
      await loadSession(definition, {
        store,
        cfg,
        t,
        editing: null,
        hasUnsavedChanges: false,
        currentEdit: { current: { selectedId: "", editing: null } },
        currentSelection: { current: "" },
        setLoading: () => {},
        setFailure: next => setError(typeof next === "function" ? next(null) : next),
        setEditing: () => {},
        updateStatus: () => {},
        refresh: async () => { if (active) await refresh(); },
      });
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(id, false);
    }
  };

  return {
    sessions,
    focused,
    liveSessions,
    attentionSessions,
    extraLiveCount,
    tone,
    busyIds,
    error,
    clearError: () => setError(null),
    selectSession: (id: string) => setPinnedId(id),
    startSession,
    stopSession,
    stopAllSessions,
    trayTemplate: copy.traySummary,
  };
}

export type HeaderSessionsController = ReturnType<typeof useHeaderSessions>;
