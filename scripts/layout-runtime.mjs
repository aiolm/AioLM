/* global window, localStorage */
/**
 * Stands in for the native side of the app in a plain browser page. The function
 * is sent to the page as source text, so it may use nothing from this module.
 * Every value is synthetic.
 * @param {{ chrome: "frameless" | "overlay" | "native"; loaded: boolean; locale: string }} options
 */
export function installSyntheticRuntime({ chrome, loaded, locale }) {
  const GIB = 1024 ** 3;
  const now = Date.now();
  const library = ["alpha", "beta", "gamma"].map(name => ({ name: `Synthetic-${name}-Q4_K_M.gguf`, path: `C:/synthetic/models/Synthetic-${name}-Q4_K_M.gguf` }));
  const first = library[0]?.path ?? "";
  const modalities = { text: true, image: false, audio: false, video: false };
  const config = {
    config_version: 7, models_dir: "C:/synthetic/models", port: 8080, active_provider: "llama.cpp", active_runtime: "b100-cpu",
    active_model: loaded ? first : "", active_backend: "cpu", active_build: "b100", ctx_size: 4096, ngl: 0, batch_size: 2048, ubatch_size: 512,
    keep: 0, cache_type_k: "f16", cache_type_v: "f16", flash_attn: "auto", n_cpu_moe: 0, threads: 0, parallel: 1, request_timeout_seconds: 3600,
    sleep_idle_seconds: -1, temperature: 0.8, top_p: 0.95, top_k: 40, spec_type: "none", spec_draft_n_max: 3, spec_draft_n_min: 0,
    spec_draft_p_min: 0, spec_draft_p_split: 0.1, spec_draft_ngl: "auto", spec_draft_device: "", spec_draft_model: "", reasoning: "auto",
    reasoning_format: "auto", reasoning_effort: "default", reasoning_budget: -1, reasoning_budget_message: "", reasoning_preserve: "auto",
    server_args: [], chat_options: {}, mmproj: "", iters: 5, lora_adapters: [], onboarding_completed: true, close_to_tray: true,
    start_api_on_launch: true, api_listed_models: [], sessions: [],
  };
  const status = loaded ? {
    id: "default", name: "Default", state: "running", model: first, url: "http://127.0.0.1:51080/v1", port: 51080, pid: 100, active_requests: 0, idle_seconds: 3,
    runtime: { backend: "cpu", build: "b100" },
    engine: { provider: "llama.cpp", runtime_id: "b100-cpu", upstream_model: first, modalities, tasks: ["generate"], chat_supported: true, request_fields: {}, tools_auto: true, tool_parser: true },
  } : { id: "default", name: "Default", state: "stopped" };
  const throughput = { livePpTps: null, liveTgTps: null, lastTgTps: 40, avgTgTps: 39, lastPpTps: 900, avgPpTps: 880, lastTtftMs: 300, avgTtftMs: 320, completedRequests: 3, totalPromptTokens: 900, totalDecodeTokens: 300 };
  const events = ["info", "warn", "error"].map((level, index) => ({ seq: index + 1, timestampMs: now - 1000 * (3 - index), level, category: "session", message: `Synthetic ${level} entry` }));
  /** @param {{ cursor?: Record<string, unknown> }} args */
  const dashboard = ({ cursor = {} }) => ({
    timestampMs: Date.now(), api: { running: loaded, url: loaded ? "http://127.0.0.1:8080/v1" : null, port: 8080 },
    system: {
      cpuPercent: 12, cpuFrequencyMhz: 4000, cpuName: "Synthetic CPU", logicalCores: 16, physicalCores: 8, ramUsedBytes: 8 * GIB, ramTotalBytes: 32 * GIB, ramPercent: 25, ramSpeedMts: 5600, ramType: "DDR5",
      gpus: [{ deviceKey: "synthetic:0", index: 0, name: "Synthetic GPU", vendor: "nvidia", localMemoryKind: "dedicated", localUsedBytes: 4 * GIB, localTotalBytes: 16 * GIB, sharedUsedBytes: 0, sharedLimitBytes: 16 * GIB, utilizationPercent: 10, temperatureC: 50, powerWatts: 60, powerLimitWatts: 200 }],
    },
    resourceHistory: { epoch: 1, lastSeq: 0, reset: !cursor.resources, points: [] }, throughput,
    modelThroughput: loaded ? [{ model: library[0]?.name, throughput, lastPpEstimated: false, lastActivityMs: now }] : [],
    throughputHistory: { epoch: 1, lastSeq: 0, reset: !cursor.throughput, points: [] },
    sessions: loaded ? [{ id: "default", name: "Default", state: "running", provider: "llama.cpp", runtimeId: "b100-cpu", model: first, url: status.url, pid: 100, activeRequests: 0, queue: { running: 0, queued: 0, slotCapacity: 1, source: "engine", slots: [] }, uptimeSeconds: 60, idleSeconds: 3, rssBytes: GIB, throughput, error: null }] : [],
    events: { epoch: 1, lastSeq: events.length, reset: !cursor.events, entries: cursor.events ? [] : events },
    terminal: { sessionId: cursor.terminalSessionId ?? "default", epoch: 1, lastSeq: 0, reset: !cursor.terminal, lines: [], pending: [] }, activeRequests: [],
  });
  /** @type {Record<string, (args: any) => unknown>} */
  const replies = {
    window_chrome: () => chrome,
    window_identity: () => ({ productName: "AioLM", isolatedDev: false }),
    get_config: () => config,
    save_config: args => Object.assign(config, args.cfg),
    server_status: () => status,
    session_list: () => ({ sessions: [status] }),
    session_summary_list: () => [],
    api_server_status: () => ({ running: loaded, url: loaded ? "http://127.0.0.1:8080/v1" : null, api_key: "synthetic-key", port: 8080 }),
    list_model_artifacts: () => ({ truncated: false, models: library.map(model => ({
      artifact: { ...model, format: "gguf", role: "model", size_bytes: GIB, file_count: 1, architectures: ["llama"], quantization: "Q4_K_M", modalities, missing: [], incomplete: false, ownership: "app", notes: [] },
      compatibility: [{ provider: "llama.cpp", status: "supported", tasks: ["generate"], modalities, limitations: [], readiness: [], reasons: [], evidence: "synthetic" }],
    })) }),
    rt_list: () => [{ build: "b100", backend: "cpu", dir: "C:/synthetic/runtimes/cpu", size_mb: 100, version: { semver: "", build: 100, commit: "0000000" } }],
    rt_probe: () => ({ backend: "cpu", build: "b100", executable: "llama-server", state: "available", version: "b100", flags: [], devices: [], diagnostics: [] }),
    provider_catalog: () => [{ id: "llama.cpp", engine: "llama.cpp", server: "llama-server", availability: { supported: true, detail: "" }, options: [] }],
    provider_runtimes: () => [{ provider: "llama.cpp", id: "b100-cpu", engine: "llama.cpp", server: "llama-server", version: "b100 (0000000)", accelerator: "cpu", installation: "managed", location: "C:/synthetic/runtimes/cpu", available: true, problems: [], backend: "cpu", build: "b100" }],
    dashboard_stream: dashboard,
    conversations_load: () => ({ warnings: [], threads: [{ id: "saved", title: "Saved conversation", titleSource: "user", systemPrompt: "", createdAt: now - 9000, updatedAt: now - 8000, messages: [{ role: "user", content: "Synthetic question", createdAt: now - 9000 }, { role: "assistant", content: "Synthetic answer", createdAt: now - 8000 }] }] }),
    conversations_import: () => 0,
    chat_new_project_mode: () => "ask",
    chat_web_settings: () => ({ enabled: false, provider: null, keys: [] }),
    chat_personalization: () => ({ instructions: [], skills: [], warnings: [], skill_warnings: [] }),
    model_context_length: () => 32768,
    hf_token_status: () => ({ configured: false }),
    check_app_update: () => ({ current_version: "0.0.1", latest_version: "0.0.1", available: false, can_install: false, release_url: "", notes: "" }),
  };
  // Lists the app asks for and that hold nothing here.
  for (const name of ["missing_model_paths", "model_deletion_journal_pending", "hf_check_model_updates", "hf_pending_downloads", "hf_installed_files", "hf_installed_snapshots", "rt_pending_downloads", "provider_runtime_options", "provider_option_schema", "provider_option_issues", "provider_environments", "runtime_auto_list", "runtime_adapter_catalog", "chat_projects", "chat_file_changes", "mcp_list_servers", "mcp_list_tools", "benchmark_sharing_owned_list", "migration_paths"]) replies[name] = () => [];

  localStorage.clear();
  localStorage.setItem("aiolm-preferences", JSON.stringify({ version: 1, values: { locale, theme: "light" } }));
  /** @type {string[]} */
  const windowCommands = [];
  let callbacks = 0;
  Object.assign(window, {
    __windowCommands: windowCommands,
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
    __TAURI_INTERNALS__: {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
      plugins: {},
      transformCallback: () => ++callbacks,
      unregisterCallback() {},
      convertFileSrc: (/** @type {string} */ path) => path,
      invoke: async (/** @type {string} */ command, args = {}) => {
        if (command.startsWith("plugin:event")) return ++callbacks;
        if (command.startsWith("plugin:window")) {
          if (/\|(minimize|toggle_maximize|close|destroy|start_dragging)$/.test(command)) windowCommands.push(command);
          return /\|is_/.test(command) ? false : null;
        }
        return structuredClone(replies[command]?.(args) ?? null);
      },
    },
  });
}
