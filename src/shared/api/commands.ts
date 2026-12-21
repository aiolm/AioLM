import { invoke, listen, isNativeRuntimeAvailable, NATIVE_RUNTIME_ERROR, type LayoutReadPhase, type UnlistenFn } from "./transport.ts";
import type { HfInstalledFile, HfSearchFormat, HfSortKey } from "./models.ts";
import type { ImageAttachment, PreparedVideoFrame } from "./types/media.ts";
import type { ModelArtifact } from "./providers.ts";
import { withSessionTransition } from '../state/sessionTransitions.ts';
import type {
  ApiServerStatus, AppConfig, DeviceReport, ResourceEstimate,
  DownloadedModel, DownloadProgress, HfModel, HfRepositoryInspection, InstalledRuntime,
  LatestInfo, McpServer, McpTool, McpToolPayload, ModelDeletionPlan, ModelDownloadProgress, ModelMetadata, PendingDownload, PendingModelDeletionCleanup,
  PendingRuntimeDownload,
  PullRequestPreview, RuntimeBundleInfo, RuntimeCapabilities, ServerStatus,
  SessionListResult, SessionStatus, SessionSummary,
  PerformanceBenchmarkRequest, PerformanceBenchmarkResult, PerformanceBenchmarkProgress, PerformanceBenchmarkAdmission,
} from "./types.ts";

export const getConfig = () => invoke<AppConfig>("get_config");
/** Whether the operating system starts AioLM at sign-in. */
export const getLaunchAtLogin = () => invoke<boolean>("launch_at_login");
/** Registers or removes AioLM's startup entry and returns the state that took effect. */
export const setLaunchAtLogin = (enabled: boolean) => invoke<boolean>("set_launch_at_login", { enabled });
/**
 * `base` is the settings `cfg` was changed from: the backend applies only that change over the
 * settings file, which another process may have written since. `deletionRecord` marks the save
 * that releases a model deletion's selection, so it is recorded before it is written.
 */
export const saveConfig = (cfg: AppConfig, deletionRecord?: string, base?: AppConfig) =>
  invoke<AppConfig>("save_config", { cfg, ...(base ? { base } : {}), ...(deletionRecord ? { deletionRecord } : {}) });
export const syncTrayState = (locale: string, modelState: string, modelName?: string | null) =>
  invoke<void>("sync_tray_state", { locale, modelState, modelName: modelName ?? null });

export { listModelArtifacts as listModels } from './providers.ts';
export const cancelModelScan = (scanId: string) => invoke<void>("cancel_model_scan", { scanId });
export const deleteModel = (path: string, paths?: string[], journal?: string) => invoke<void>("delete_model", { path, ...(paths ? { paths } : {}), ...(journal ? { journal } : {}) });
/** What deleting a model would leave pointing at it, after the refusals the deletion itself raises. Changes nothing. */
export const modelDeletionPlan = (path: string, paths?: string[]) => invoke<ModelDeletionPlan>("model_deletion_plan", { path, ...(paths ? { paths } : {}) });
/** Saved model paths that no longer exist, checked the way a launch opens them. */
export const missingModelPaths = (paths: string[]) => invoke<string[]>("missing_model_paths", { paths });
/** Record a deletion before anything changes, so a later start can finish or undo it. Returns the record's id. */
export const beginModelDeletion = (path: string, paths: string[] | undefined, plan: ModelDeletionPlan) =>
  invoke<string>("model_deletion_journal_begin", { path, ...(paths ? { paths } : {}), plan });
/** Drop a deletion's record once its settings changes are saved. Repeating it is harmless. */
export const finishModelDeletion = (id: string) => invoke<void>("model_deletion_journal_finish", { id });
/** Deletions an earlier run finished whose references are still to clean. */
export const pendingModelDeletionCleanups = () => invoke<PendingModelDeletionCleanup[]>("model_deletion_journal_pending");
export const pickModelsDir = () => invoke<string | null>("pick_models_dir");
export const pickLoraAdapter = () => invoke<string | null>("pick_lora_adapter");
/** An empty query lists the catalog itself, which is what Discover opens on. Without a format every repository is listed. */
export const hfSearchModels = (query: string, limit = 20, sort: HfSortKey = "trendingScore", format?: HfSearchFormat) =>
  invoke<HfModel[]>("hf_search_models", { query, limit, sort, ...(format ? { format } : {}) });
export const hfInstalledFiles = (repoId: string, files: string[], modelsDir: string) =>
  invoke<HfInstalledFile[]>("hf_installed_files", { repoId, files, modelsDir });
/** Reads GGUF and Safetensors choices, plus whole-snapshot availability, from one tree. */
export const hfModelFiles = (repoId: string) => invoke<HfRepositoryInspection>("hf_model_files", { repoId });
export interface HfTokenStatus { configured: boolean }
export const hfTokenStatus = () => invoke<HfTokenStatus>("hf_token_status");
export const hfSetToken = (token: string) => invoke<HfTokenStatus>("hf_set_token", { token });
export const hfClearToken = () => invoke<HfTokenStatus>("hf_clear_token");
/** Hugging Face's answer for the saved token: `account` is the name it reported, when it reported one. */
export interface HfTokenCheck { valid: boolean; account: string | null }
/** Sends the saved token to huggingface.co once to ask whether it is accepted. */
export const hfCheckToken = () => invoke<HfTokenCheck>("hf_check_token");
export const hfOpenModelCard = (repoId: string) => invoke<void>("hf_open_model_card", { repoId });
/** A split GGUF downloads all parts from one revision and returns its first entrypoint. */
export const hfDownloadModel = (
  repoId: string,
  filePath: string,
  modelsDir: string,
  includeCompanions?: boolean,
  revision?: string,
  downloadId?: string,
) =>
  invoke<DownloadedModel>("hf_download_model", {
    repoId,
    filePath,
    modelsDir,
    ...(includeCompanions !== undefined ? { includeCompanions } : {}),
    ...(revision !== undefined ? { revision } : {}),
    ...(downloadId !== undefined ? { downloadId } : {}),
  });
export const hfCancelDownload = (downloadId?: string) =>
  downloadId !== undefined
    ? invoke<void>("hf_cancel_download", { downloadId })
    : invoke<void>("hf_cancel_download");
/** Interrupted model downloads, most recent first. */
export const hfPendingDownloads = () => invoke<PendingDownload[]>("hf_pending_downloads");
/** Delete an interrupted download's staged data and forget it. */
export const hfDiscardDownload = (id: string) => invoke<void>("hf_discard_download", { id });
/** A selected weight includes its required model assets; omission downloads the whole snapshot. */
export const hfDownloadSnapshot = (
  repoId: string,
  modelsDir: string,
  filePath?: string,
  revision?: string,
  downloadId?: string,
) =>
  invoke<ModelArtifact>('hf_download_snapshot', {
    repoId,
    modelsDir,
    ...(filePath !== undefined ? { filePath } : {}),
    ...(revision !== undefined ? { revision } : {}),
    ...(downloadId !== undefined ? { downloadId } : {}),
  });
export const pickAttachment = () => invoke<string | null>("pick_attachment");
export interface AttachmentDirectoryEntry {
  name: string;
  directory: boolean;
}
/** One level of folders and attachable files for `@path` completion; unreadable folders list nothing. */
export const listAttachmentDirectory = (path: string) =>
  invoke<AttachmentDirectoryEntry[]>('list_attachment_directory', { path });
/** Grants a typed absolute or `~` path after native approval; `null` when the user declines. */
export const selectTypedAttachment = (path: string) => invoke<string | null>('select_typed_attachment', { path });
export interface AttachmentDropNotice {
  id: string | null;
  count: number;
  position: { x: number; y: number };
  error?: string;
}
/** Claims only paths captured by a genuine native drop; callers cannot supply paths. */
export const claimAttachmentDrop = (id: string) => invoke<string | null>('claim_attachment_drop', { id });
export const discardAttachmentDrop = (id: string) => invoke<void>('discard_attachment_drop', { id });
export interface AttachmentDragNotice {
  state: 'enter' | 'over' | 'leave';
  position?: { x: number; y: number };
}
export async function onAttachmentDrop(callback: (notice: AttachmentDropNotice) => void): Promise<UnlistenFn> {
  if (!isNativeRuntimeAvailable()) return () => undefined;
  return listen<AttachmentDropNotice>('aiolm://attachments-dropped', event => callback(event.payload));
}
export async function onAttachmentDrag(callback: (notice: AttachmentDragNotice) => void): Promise<UnlistenFn> {
  if (!isNativeRuntimeAvailable()) return () => undefined;
  return listen<AttachmentDragNotice>('aiolm://attachments-drag', event => callback(event.payload));
}
export const importMedia = (path: string) => invoke<ImageAttachment>('import_media', { path });
export const importPastedImage = (base64Data: string, mime: string, name: string) =>
  invoke<ImageAttachment>('import_pasted_image', { base64Data, mime, name });
export const resolveMedia = (reference: string, providerId: import('./providers').ProviderId) => invoke<import('./types').ChatContentPart>('resolve_media', { reference, providerId });
export interface MediaTranscription { text: string; sessionId: string; model: string }
async function mediaOperation<T>(command: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const operationId = crypto.randomUUID();
  const cancel = () => { void invoke<void>('cancel_media_operation', { operationId }).catch(() => undefined); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const result = await invoke<T>(command, { ...args, operationId });
    signal?.throwIfAborted();
    return result;
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}
/** Uses one explicitly selected local speech session and immutable audio. */
export const transcribeMedia = (reference: string, sessionId: string, signal?: AbortSignal) =>
  mediaOperation<MediaTranscription>('transcribe_media', { reference, sessionId }, signal);
export interface VideoFrames { frames: PreparedVideoFrame[] }
/** Samples local video into immutable images; never reads a caller URL. */
export const extractVideoFrames = (reference: string, signal?: AbortSignal, maxFrames = 4) =>
  mediaOperation<VideoFrames>('extract_video_frames', { reference, maxFrames }, signal);
export const readDocumentText = (path: string) => invoke<string>("read_document_text", { path });

export const mcpListServers = () => invoke<McpServer[]>("mcp_list_servers");
export const mcpSaveServer = (server: McpServer) => invoke<McpServer[]>("mcp_save_server", { server });
export const mcpRemoveServer = (id: string) => invoke<McpServer[]>("mcp_remove_server", { id });
export const mcpListTools = async (id: string): Promise<McpTool[]> => {
  const tools = await invoke<McpToolPayload[]>("mcp_list_tools", { id });
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description ?? undefined,
    input_schema: tool.inputSchema !== undefined ? tool.inputSchema : tool.input_schema ?? null,
  }));
};
/** `callId` makes the call stoppable through {@link mcpCancelToolCall}. */
export const mcpCallTool = (id: string, name: string, argumentsValue: Record<string, unknown>, callId?: string) =>
  invoke<unknown>("mcp_call_tool", callId ? { id, name, arguments: argumentsValue, callId } : { id, name, arguments: argumentsValue });
/** Stop the call started with `callId`, including its approval wait. Safe to send before the call itself arrives. */
export const mcpCancelToolCall = (callId: string) => invoke<void>("mcp_cancel_tool_call", { callId });

export interface LaunchOptions { persist?: boolean; operationId?: string }
export const startServer = (cfg: AppConfig, options?: LaunchOptions) => invoke<string>("start_server", { cfg, ...options });
/** `sessionId` names the session being loaded, which status views then report as
 * starting from the preflight on; stopping that session cancels the preflight. */
export const allowVerificationOverride = (key: string) => invoke<void>("allow_verification_override", { key });

export const preflightLaunch = (cfg: AppConfig, operationId?: string, sessionId?: string) =>
  invoke<AppConfig>('preflight_launch', { cfg, ...(operationId ? { operationId } : {}), ...(sessionId ? { sessionId } : {}) });
/** Cancel only this preflight, including one whose IPC command is still queued. */
export const cancelLaunchPreflight = (operationId: string) => invoke<void>('preflight_launch_cancel', { operationId });
/** Cancel one launch across preflight, queue admission and its native generation. */
export const cancelLaunch = (operationId: string, sessionId = 'default') => invoke<void>('launch_cancel', { operationId, sessionId });
/** Accept one blocked GPU placement, using the key printed in its refusal. */
export const applyRequestSettings = (cfg: AppConfig, sessionId = 'default') => invoke<NonNullable<ServerStatus['execution']>>('apply_request_settings', { cfg, sessionId });
export const stopServer = () => invoke<void>("stop_server");
export const unloadModel = () => invoke<void>("unload_model");
export const serverActivity = (phase: "start" | "end" | "touch", sessionId?: string) => invoke<void>("server_activity", { phase, ...(sessionId ? { sessionId } : {}) });
export const serverStatus = (phase: LayoutReadPhase = "initial") => invoke<ServerStatus>("server_status", undefined, phase);
/** The public API listener has its own lifecycle; loading or unloading a model never touches it. */
export const startApiServer = () => invoke<ApiServerStatus>("start_api_server");
export const stopApiServer = () => invoke<void>("stop_api_server");
export const apiServerStatus = (phase: LayoutReadPhase = "initial") => invoke<ApiServerStatus>("api_server_status", undefined, phase);
export const setApiKey = (key: string) => invoke<ApiServerStatus>("set_api_key", { key });

export const performanceBenchAdmission = (cfg: AppConfig, request: PerformanceBenchmarkRequest) =>
  invoke<PerformanceBenchmarkAdmission>("performance_bench_admission", { cfg, request });
export const runPerformanceBench = (cfg: AppConfig, request: PerformanceBenchmarkRequest) =>
  invoke<PerformanceBenchmarkResult>("run_performance_bench", { cfg, request });
export const benchCancel = () => invoke<void>("bench_cancel");

/** Multi-session facade. The default legacy commands remain the source of truth for id=default. */
export const sessionList = (phase: LayoutReadPhase = "initial") => invoke<SessionStatus[] | SessionListResult>("session_list", undefined, phase);
export const sessionSummaryList = () => invoke<SessionSummary[]>("session_summary_list");
/** Loads one session; every other session keeps running. */
export const sessionStart = (sessionId: string, cfg: AppConfig, options?: LaunchOptions) =>
  withSessionTransition(() => invoke<SessionStatus>("session_start", { sessionId, cfg, ...options }));
export const sessionStop = (sessionId: string) =>
  withSessionTransition(() => invoke<void>("session_stop", { sessionId }));
export const sessionUnload = (sessionId: string) =>
  withSessionTransition(() => invoke<void>("session_unload", { sessionId }));

export function normalizeSessionList(value: SessionStatus[] | SessionListResult): SessionStatus[] {
  return Array.isArray(value) ? value : Array.isArray(value.sessions) ? value.sessions : [];
}

export const deviceProfile = () => invoke<DeviceReport>("device_profile");
export const modelMetadata = (path: string) =>
  invoke<ModelMetadata>("model_metadata", { path });
/** The longest context the model itself declares, from its GGUF header or `config.json`. */
export const modelContextLength = (path: string) =>
  invoke<number | null>("model_context_length", { path });
export const estimateModelResources = (config: AppConfig, runtimeDevices: readonly string[] = []) =>
  invoke<ResourceEstimate>("estimate_model_resources", { config, runtimeDevices });

export const rtList = () => invoke<InstalledRuntime[]>("rt_list");
export const rtLatest = (backend: string, refresh = false) => invoke<LatestInfo>("rt_latest", { backend, refresh });
export const rtInstall = (backend: string, build: string) =>
  invoke<InstalledRuntime>("rt_install", { backend, build });
export const rtPrPreview = (backend: string, source: string) =>
  invoke<PullRequestPreview>("rt_pr_preview", { backend, source });
/**
 * `confirmedCommit` is the head the user actually approved in the preview. The
 * backend re-resolves the PR and refuses the build if the head has moved since,
 * so a force-push cannot ride in on an earlier confirmation.
 */
export const rtInstallPr = (backend: string, source: string, confirmedCommit: string) =>
  invoke<InstalledRuntime>("rt_install_pr", { backend, source, confirmedCommit });
export const rtExport = (backend: string, build: string) =>
  invoke<RuntimeBundleInfo>("rt_export", { backend, build });
export const rtImport = () => invoke<InstalledRuntime>("rt_import");
export const rtCancel = () => invoke<void>("rt_cancel");
/** Engine downloads interrupted before finishing; most recent first. */
export const rtPendingDownloads = () =>
  invoke<PendingRuntimeDownload[]>("rt_pending_downloads");
/** Removes one interrupted engine download's entry and its staged bytes. */
export const rtDiscardPendingDownload = (id: string) =>
  invoke<void>("rt_discard_pending_download", { id });
export const rtUninstall = (backend: string, build: string) =>
  invoke<void>("rt_uninstall", { backend, build });
export const rtProbe = (backend = "", build = "") => invoke<RuntimeCapabilities>("rt_probe", { backend, build });

export function onRuntimeProgress(
  cb: (progress: DownloadProgress) => void,
): Promise<UnlistenFn> {
  if (!isNativeRuntimeAvailable()) return Promise.reject(new Error(NATIVE_RUNTIME_ERROR));
  return listen<DownloadProgress>("runtime-download-progress", (event) => cb(event.payload));
}

export function onPerformanceBenchmarkProgress(cb: (progress: PerformanceBenchmarkProgress) => void): Promise<UnlistenFn> {
  if (!isNativeRuntimeAvailable()) return Promise.reject(new Error(NATIVE_RUNTIME_ERROR));
  return listen<PerformanceBenchmarkProgress>("performance-bench-progress", (event) => cb(event.payload));
}

/** A model load was accepted or released by the backend, before or without any
 * process change a status poll would otherwise be the first to notice. */
export function onSessionLaunchChanged(cb: () => void): Promise<UnlistenFn> {
  if (!isNativeRuntimeAvailable()) return Promise.reject(new Error(NATIVE_RUNTIME_ERROR));
  return listen<null>("session-launch-changed", () => cb());
}

export function onModelDownloadProgress(
  cb: (progress: ModelDownloadProgress) => void,
): Promise<UnlistenFn> {
  if (!isNativeRuntimeAvailable()) return Promise.reject(new Error(NATIVE_RUNTIME_ERROR));
  return listen<ModelDownloadProgress>("model-download-progress", (event) => cb(event.payload));
}
