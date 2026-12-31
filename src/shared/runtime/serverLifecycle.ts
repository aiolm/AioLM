import type { ServerState } from "../api/types.ts";
import { ipcErrorCode, isIpcErrorKind } from "../api/ipcError.ts";
import { HttpError } from "../api/http.ts";
import { translate, type UnifiedKey } from "../i18n/i18nUnified.ts";
import type { Locale } from "../i18n/i18nCatalog.ts";

export type LifecycleErrorKind = "active-response" | "busy" | "timeout" | "port" | "executable" | "runtime" | "model" | "file" | "exit" | "crashed" | "connection" | "memory" | "configuration" | "unknown";

/** Stable reasons emitted by the native launch/readiness layers. */
const FAILURE_CODE_KINDS: Record<string, LifecycleErrorKind> = {
  active_response: "active-response",
  model_file_missing: "file",
  model_file_incomplete: "file",
  model_file_unreadable: "file",
  model_file_invalid: "file",
  model_incompatible: "model",
  runtime_not_installed: "runtime",
  runtime_executable_missing: "executable",
  runtime_unsupported: "runtime",
  runtime_probe_required: "runtime",
  runtime_dependency_missing: "runtime",
  rocm_sdk_data_missing: "runtime",
  rocm_sdk_mismatch: "runtime",
  windows_rocm_sdk_missing: "runtime",
  rocm_sdk_missing: "runtime",
  configuration_invalid: "configuration",
  gpu_placement_invalid: "configuration",
  verification_failed: "configuration",
  unknown_failure: "unknown",
  engine_exited_before_ready: "exit",
  engine_crashed: "crashed",
  startup_timeout: "timeout",
  connection_timeout: "connection",
  connection_config_invalid: "connection",
  connection_verification_failed: "connection",
  port_conflict: "port",
  memory_exhausted: "memory",
};

export function classifyLifecycleError(error: unknown, code?: string): LifecycleErrorKind {
  const structuredCode = code ?? ipcErrorCode(error);
  if (structuredCode) {
    const kind = FAILURE_CODE_KINDS[structuredCode];
    if (kind) return kind;
  }
  // Native kinds remain useful for older callers, but engine log text is never
  // used to infer a cause.
  if (isIpcErrorKind(error, "busy")) return "busy";
  if (isIpcErrorKind(error, "timeout")) return "timeout";
  if (error instanceof HttpError) {
    if (error.code === "timeout") return "timeout";
    if (error.code === "network" || (error.code === "http" && (
      error.status === 401 || error.status === 403 || error.status === 408 ||
      error.status === 429 || (error.status !== undefined && error.status >= 500)
    ))) return "connection";
  }
  return "unknown";
}

const LIFECYCLE_HINT_KEYS: Record<LifecycleErrorKind, UnifiedKey> = {
  "active-response": "lifecycle.activeResponse",
  busy: "lifecycle.busy",
  timeout: "lifecycle.timeout",
  port: "lifecycle.port",
  executable: "lifecycle.executable",
  runtime: "lifecycle.runtime",
  model: "lifecycle.model",
  file: "lifecycle.file",
  exit: "lifecycle.exit",
  crashed: "lifecycle.crashed",
  connection: "lifecycle.connection",
  memory: "lifecycle.memory",
  configuration: "lifecycle.configuration",
  unknown: "lifecycle.unknown",
};

export function lifecycleErrorHint(error: unknown, locale: Locale, code?: string): string {
  return translate(locale, LIFECYCLE_HINT_KEYS[classifyLifecycleError(error, code)]);
}

export function lifecycleErrorMessage(action: "start" | "stop", error: unknown, locale: Locale, code?: string): string {
  const kind = classifyLifecycleError(error, code);
  const detail = error instanceof Error ? error.message : String(error);
  const prefix = translate(locale, action === "start" ? "lifecycle.startFailed" : "lifecycle.stopFailed");
  const hint = translate(locale, LIFECYCLE_HINT_KEYS[kind]);
  return `${prefix}: ${hint}${detail ? ` (${detail})` : ""}`;
}

/** A user-requested or superseded load, distinguished from engine diagnostics. */
export function isLifecycleCancellation(error: unknown): boolean {
  return isIpcErrorKind(error, "cancelled");
}

export function nextPollDelay(baseMs: number, failures: number): number {
  const safeBase = Math.max(250, baseMs);
  return Math.min(10_000, safeBase * 2 ** Math.min(4, Math.max(0, failures)));
}

export function shouldPoll(visibility: DocumentVisibilityState | "unknown"): boolean {
  return visibility !== "hidden";
}

export function shouldAutoStart(enabled: boolean, state: string, busy: boolean, consumed: boolean, configRevision: number): boolean {
  return enabled && !consumed && !busy && state === "stopped" && configRevision === 1;
}

/** Header and page copy describe the model, never the API listener, which has its own status. */
export function modelStatusKey(state: ServerState): UnifiedKey {
  return ({
    running: "status.ready", stopped: "status.stopped", starting: "status.loading",
    stopping: "status.unloading", failed: "status.failed", crashed: "status.crashed",
  } as const)[state];
}

export function isServerRunning(state: string): boolean {
  return state === "running";
}

/** Running plus the starting/stopping transitions around it, for callers that must
 * treat the server as unavailable/locked throughout the whole lifecycle transition. */
export function isServerBusy(state: string): boolean {
  return state === "running" || state === "starting" || state === "stopping";
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    void promise.then(resolve, reject).finally(() => { clearTimeout(timer); });
  });
}
