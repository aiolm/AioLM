import { useCallback, useEffect, useRef, useState } from "react";
import { clearEngineContextLimits, CONTEXT_LIMIT_CHANGED_EVENT, contextSizeTargetKey, resolveContextLimit, setUserContextSize, type ContextLimit, type ContextTarget } from "../../lib/context/contextLimit";
import { configuredContextSize } from "../../lib/context/providerChatContext";

export interface ChatContextLimitState {
  /** `null` until the first limit resolves or when no target exists. */
  limit: ContextLimit | null;
  /** Stable key identifying the active engine/provider and model, or `null` when absent. */
  targetKey: string | null;
  /** Saves the user's size for this engine and model; `null` goes back to the automatic size. */
  setSize: (size: number | null) => void;
}

/**
 * The context size of the running session's model. Read again when the
 * session, its process, its configured size, or its model changes, and
 * whenever a size is learned from the engine or set by the user. `instance`
 * names the running process, so a restart with another size is read again,
 * while live updates on the same `targetKey` keep showing the previous limit
 * without flickering. A `null` target (unloaded or stopped) clears `limit`
 * to `null` so the meter renders only the used token count.
 */
export function useChatContextLimit(target: ContextTarget | null, instance: string): ChatContextLimitState {
  const targetKey = target ? contextSizeTargetKey(target) : null;
  const configured = target ? configuredContextSize(target.config) : null;
  const liveBaseUrl = target?.baseUrl || null;
  const key = target ? `${target.baseUrl}\n${target.model}\n${target.engine?.upstream_model ?? ""}\n${instance}\n${configured ?? ""}` : null;
  const targetRef = useRef(target);
  targetRef.current = target;
  const lastBaseUrlRef = useRef<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{ key: string; targetKey: string | null; limit: ContextLimit } | null>(null);

  useEffect(() => {
    const previous = lastBaseUrlRef.current;
    lastBaseUrlRef.current = liveBaseUrl;
    if (previous && !liveBaseUrl) clearEngineContextLimits(previous);
  }, [liveBaseUrl]);

  useEffect(() => {
    const refresh = () => setRevision((value) => value + 1);
    window.addEventListener(CONTEXT_LIMIT_CHANGED_EVENT, refresh);
    return () => window.removeEventListener(CONTEXT_LIMIT_CHANGED_EVENT, refresh);
  }, []);

  useEffect(() => {
    const current = targetRef.current;
    if (key === null || !current) return;
    const controller = new AbortController();
    resolveContextLimit({ ...current, instance: instance || current.instance }, controller.signal).then(
      (limit) => { if (!controller.signal.aborted) setState({ key, targetKey, limit }); },
      () => undefined,
    );
    return () => controller.abort();
  }, [key, revision, targetKey, instance]);

  const setSize = useCallback((size: number | null) => {
    if (targetRef.current) setUserContextSize(targetRef.current, size);
  }, []);
  const limit = state !== null && (state.key === key || (targetKey !== null && state.targetKey === targetKey)) ? state.limit : null;
  return { limit, targetKey, setSize };
}
